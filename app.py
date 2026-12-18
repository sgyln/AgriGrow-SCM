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
from database import backend, demo_fallback, transaction, DatabaseIntegrityError, DatabaseUnavailableError

ROOT=Path(__file__).parent
# Vercel's filesystem is read-only except /tmp, where the demo database lives.
DB=Path(os.getenv("AGRIGROW_DB",str(Path("/tmp/agrigrow.db") if os.environ.get("VERCEL") else ROOT/"agrigrow.db")))
def now(): return datetime.datetime.now(datetime.timezone.utc).isoformat()
def fail(code,msg): raise HTTPException(code,msg)
def password(p,s=None):
    s=s or secrets.token_hex(16)
    return s+"$"+hashlib.pbkdf2_hmac("sha256",p.encode(),bytes.fromhex(s),600000).hex()
@contextmanager
def db(write=False):
    ensure_init()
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
def move(c,u,l,delta,kind,source,reason="",at=None):
    c.execute("UPDATE listings SET on_hand=on_hand+? WHERE id=?",(delta,l["id"]))
    c.execute("INSERT INTO movements(listing_id,delta,kind,source,actor,reason,created) VALUES(?,?,?,?,?,?,?)",(l["id"],delta,kind,source,u["name"],reason,at or now()))
def notify(c,uid,msg): c.execute("INSERT INTO notifications(user_id,message,created) VALUES(?,?,?)",(uid,msg,now()))
SQLITE_SCHEMA="""
CREATE TABLE IF NOT EXISTS stores(id INTEGER PRIMARY KEY,name TEXT NOT NULL,location TEXT NOT NULL,active INTEGER NOT NULL DEFAULT 1,contact TEXT NOT NULL DEFAULT '',hours TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY,name TEXT NOT NULL,email TEXT UNIQUE NOT NULL,hash TEXT NOT NULL,role TEXT NOT NULL,store_id INTEGER REFERENCES stores(id),active INTEGER DEFAULT 1,phone TEXT NOT NULL DEFAULT '',address TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY,user_id INTEGER REFERENCES users(id),expires TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS listings(id INTEGER PRIMARY KEY,store_id INTEGER NOT NULL REFERENCES stores(id),sku TEXT NOT NULL,name TEXT NOT NULL,category TEXT NOT NULL,unit TEXT NOT NULL,price INTEGER CHECK(price>=0),on_hand INTEGER DEFAULT 0 CHECK(on_hand>=0),reserved INTEGER DEFAULT 0 CHECK(reserved>=0 AND reserved<=on_hand),threshold INTEGER DEFAULT 10 CHECK(threshold>=0),active INTEGER DEFAULT 1,description TEXT NOT NULL DEFAULT '',supplier_id INTEGER,UNIQUE(store_id,sku));
CREATE TABLE IF NOT EXISTS suppliers(id INTEGER PRIMARY KEY,store_id INTEGER REFERENCES stores(id),name TEXT NOT NULL,contact TEXT,lead_days INTEGER CHECK(lead_days>=0),active INTEGER DEFAULT 1,email TEXT NOT NULL DEFAULT '',phone TEXT NOT NULL DEFAULT '',address TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS pos(id INTEGER PRIMARY KEY,store_id INTEGER REFERENCES stores(id),supplier_id INTEGER REFERENCES suppliers(id),listing_id INTEGER REFERENCES listings(id),qty INTEGER CHECK(qty>0),cost INTEGER CHECK(cost>=0),received INTEGER DEFAULT 0 CHECK(received>=0 AND received<=qty),status TEXT DEFAULT 'Draft',eta TEXT,created TEXT,notes TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS po_lines(id INTEGER PRIMARY KEY,po_id INTEGER NOT NULL REFERENCES pos(id),listing_id INTEGER NOT NULL REFERENCES listings(id),qty INTEGER NOT NULL CHECK(qty>0),cost INTEGER NOT NULL CHECK(cost>=0),received INTEGER NOT NULL DEFAULT 0 CHECK(received>=0 AND received<=qty),UNIQUE(po_id,listing_id));
CREATE TABLE IF NOT EXISTS receipts(id INTEGER PRIMARY KEY,po_id INTEGER REFERENCES pos(id),accepted INTEGER CHECK(accepted>=0),rejected INTEGER CHECK(rejected>=0),lot TEXT,expiry TEXT,reason TEXT,created TEXT,line_id INTEGER REFERENCES po_lines(id));
CREATE TABLE IF NOT EXISTS orders(id INTEGER PRIMARY KEY,store_id INTEGER REFERENCES stores(id),farmer_id INTEGER REFERENCES users(id),status TEXT,fulfillment TEXT,payment_method TEXT,payment_status TEXT DEFAULT 'Unpaid',contact TEXT,address TEXT,total INTEGER,created TEXT,updated TEXT,completed_at TEXT,notes TEXT DEFAULT '',courier TEXT NOT NULL DEFAULT '',vehicle TEXT NOT NULL DEFAULT '',delivery_eta TEXT NOT NULL DEFAULT '',dispatched_at TEXT);
CREATE TABLE IF NOT EXISTS order_lines(id INTEGER PRIMARY KEY,order_id INTEGER REFERENCES orders(id),listing_id INTEGER REFERENCES listings(id),name TEXT,sku TEXT,unit TEXT,qty INTEGER CHECK(qty>0),price INTEGER,returned INTEGER DEFAULT 0 CHECK(returned>=0 AND returned<=qty));
CREATE TABLE IF NOT EXISTS order_events(id INTEGER PRIMARY KEY,order_id INTEGER NOT NULL REFERENCES orders(id),status TEXT NOT NULL,note TEXT NOT NULL DEFAULT '',actor TEXT NOT NULL,created TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS movements(id INTEGER PRIMARY KEY,listing_id INTEGER REFERENCES listings(id),delta INTEGER,kind TEXT,source TEXT,actor TEXT,reason TEXT,created TEXT);
CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY,store_id INTEGER,actor TEXT,entity TEXT,ref INTEGER,action TEXT,reason TEXT,created TEXT);
CREATE TABLE IF NOT EXISTS notifications(id INTEGER PRIMARY KEY,user_id INTEGER REFERENCES users(id),message TEXT,created TEXT,read INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS idempotency(user_id INTEGER,operation TEXT,key TEXT,fingerprint TEXT,response TEXT,PRIMARY KEY(user_id,operation,key));
CREATE TABLE IF NOT EXISTS auth_attempts(key TEXT PRIMARY KEY,count INTEGER NOT NULL CHECK(count>=0),window_start INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT NOT NULL DEFAULT '',note TEXT NOT NULL DEFAULT '');
"""
# Columns added after the first schema. Older local databases are upgraded in place.
SQLITE_COLUMNS={"stores":[("contact","TEXT NOT NULL DEFAULT ''"),("hours","TEXT NOT NULL DEFAULT ''")],
 "users":[("phone","TEXT NOT NULL DEFAULT ''"),("address","TEXT NOT NULL DEFAULT ''")],
 "listings":[("description","TEXT NOT NULL DEFAULT ''"),("supplier_id","INTEGER")],
 "suppliers":[("email","TEXT NOT NULL DEFAULT ''"),("phone","TEXT NOT NULL DEFAULT ''"),("address","TEXT NOT NULL DEFAULT ''")],
 "pos":[("notes","TEXT NOT NULL DEFAULT ''")],
 "receipts":[("line_id","INTEGER REFERENCES po_lines(id)")],
 "orders":[("courier","TEXT NOT NULL DEFAULT ''"),("vehicle","TEXT NOT NULL DEFAULT ''"),("delivery_eta","TEXT NOT NULL DEFAULT ''"),("dispatched_at","TEXT")]}

def backfill_po_lines(c):
    # Purchase orders created before multi-line purchasing become one line each.
    c.execute("INSERT INTO po_lines(po_id,listing_id,qty,cost,received) SELECT p.id,p.listing_id,p.qty,p.cost,p.received FROM pos p WHERE NOT EXISTS(SELECT 1 FROM po_lines pl WHERE pl.po_id=p.id)")
    c.execute("UPDATE receipts SET line_id=(SELECT MIN(pl.id) FROM po_lines pl WHERE pl.po_id=receipts.po_id) WHERE line_id IS NULL")

# The four AgriGrow accounts. Their starting password is never stored in the code or the
# starting data. The owner types it into the starting_password row of the settings table
# (Supabase: Table Editor, schema agrigrow, table settings). The next page load sets it on
# the accounts that are still waiting and then clears the row, so it is not kept as text.
# AGRIGROW_SEED_PASSWORD is a fallback for local development and tests only.
SEED_PASSWORD_ENV="AGRIGROW_SEED_PASSWORD"
PASSWORD_SETTING="starting_password"
PASSWORD_NOTE="Type the starting password for the AgriGrow accounts in value (12 characters or more), save, then reload the sign-in page. AgriGrow sets it on the accounts and clears this value."
UNSET_HASH="unset"        # account waiting for the starting password
NO_LOGIN_HASH="no-login"  # customer record without an online account
ACCOUNTS=[("kaye@agrigrow.ph","Kaye Villanueva","manager","0917 552 1101",""),
    ("symon@agrigrow.ph","Symon Dela Cruz","staff","0917 552 1102",""),
    ("asha@agrigrow.ph","Asha Bautista","farmer","0918 734 2210","Purok 5, Brgy. Alijis, Bacolod City"),
    ("sapugay@agrigrow.ph","Ren Sapugay","admin","0917 552 1100","")]
def has_settings(c):
    if backend()!="supabase": return True
    return c.execute("SELECT to_regclass('agrigrow.settings') IS NOT NULL AS ok").fetchone()["ok"]
def ensure_password_row(c):
    if has_settings(c):
        c.execute("INSERT INTO settings(key,value,note) VALUES(?,?,?) ON CONFLICT(key) DO NOTHING",(PASSWORD_SETTING,"",PASSWORD_NOTE))
def starting_hash():
    return UNSET_HASH
def waiting_accounts(c):
    return bool(c.execute("SELECT 1 FROM users WHERE hash=? LIMIT 1",(UNSET_HASH,)).fetchone())
def sync_seed_accounts(c):
    """Give the accounts that are still waiting the starting password from the settings row
    (or, for local development, AGRIGROW_SEED_PASSWORD), then clear the row."""
    if not waiting_accounts(c): return False
    typed=None
    if has_settings(c):
        r=c.execute("SELECT value FROM settings WHERE key=?",(PASSWORD_SETTING,)).fetchone()
        typed=(r["value"] or "").strip() if r else None
    value=typed or os.environ.get(SEED_PASSWORD_ENV) or None
    if not value: return False
    for email,*_ in ACCOUNTS:
        c.execute("UPDATE users SET hash=? WHERE email=? AND hash=?",(password(value),email,UNSET_HASH))
    if typed:
        stamp=datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=8))).strftime("%b %d, %Y %I:%M %p")
        c.execute("UPDATE settings SET value='',note=? WHERE key=?",(f"Set on the AgriGrow accounts on {stamp} (Philippine time) and cleared from here. "+PASSWORD_NOTE,PASSWORD_SETTING))
    return True
def accounts_ready():
    """True once no account is waiting for its starting password. Applies a password
    that was just typed into the settings row."""
    try:
        with db() as c:
            if not waiting_accounts(c): return True
        with db(True) as c:
            sync_seed_accounts(c)
            return not waiting_accounts(c)
    except Exception:
        return True

def seed(c):
    """Starting data for AgriGrow: three branches in Negros Occidental, their suppliers,
    products, purchase orders and six months of farmer orders."""
    stamp=lambda days,hours=0:(datetime.datetime.now(datetime.timezone.utc)-datetime.timedelta(days=days,hours=hours)).isoformat()
    s1=insert_id(c,"INSERT INTO stores(name,location,contact,hours) VALUES(?,?,?,?)",("AgriGrow Bacolod","Lacson St., Bacolod City","034 433 5101","Mon–Sat 7:00–18:00"))
    s2=insert_id(c,"INSERT INTO stores(name,location,contact,hours) VALUES(?,?,?,?)",("AgriGrow Silay","Rizal St., Silay City","034 495 5202","Mon–Sun 6:00–17:00"))
    s3=insert_id(c,"INSERT INTO stores(name,location,contact,hours) VALUES(?,?,?,?)",("AgriGrow Kabankalan","Guanzon St., Kabankalan City","034 471 5303","Mon–Sat 7:00–17:30"))
    users={}
    for email,name,role,phone,address in ACCOUNTS:
        users[role]=insert_id(c,"INSERT INTO users(name,email,hash,role,store_id,phone,address) VALUES(?,?,?,?,?,?,?)",(name,email,starting_hash(),role,s1 if role in ("manager","staff") else None,phone,address))
    staff_name=next(a[1] for a in ACCOUNTS if a[2]=="staff")
    # Regular customers who order through the store counter (no online account).
    customers=[("Ramil Gatdula","ramil.gatdula@farmers.example","0919 410 3301","Brgy. Taculing, Bacolod City"),
        ("Liza Ocampo","liza.ocampo@farmers.example","0927 118 4402","Brgy. Granada, Bacolod City"),
        ("Nonoy Abellar","nonoy.abellar@farmers.example","0916 552 7703","Brgy. Ma-ao, Bago City"),
        ("Marites Lacson","marites.lacson@farmers.example","0918 664 2204","Brgy. Concepcion, Talisay City"),
        ("Dodong Villaflor","dodong.villaflor@farmers.example","0915 330 8805","Brgy. Guimbala-on, Silay City"),
        ("Gina Tupas","gina.tupas@farmers.example","0939 271 5506","Brgy. Tampalon, Kabankalan City")]
    farmer_info={users["farmer"]:(ACCOUNTS[2][3],ACCOUNTS[2][4])}
    cust=[]
    for name,email,phone,address in customers:
        uid=insert_id(c,"INSERT INTO users(name,email,hash,role,store_id,phone,address) VALUES(?,?,?,?,?,?,?)",(name,email,NO_LOGIN_HASH,"farmer",None,phone,address))
        cust.append(uid); farmer_info[uid]=(phone,address)
    buyers=[users["farmer"]]+cust[:4]
    suppliers=[insert_id(c,"INSERT INTO suppliers(store_id,name,contact,lead_days,email,phone,address) VALUES(?,?,?,?,?,?,?)",x) for x in [
        (s1,"GreenFields Agricultural Supply","Ramon Dela Cruz",5,"orders@greenfields.example","034 433 1100","Mandalagan, Bacolod City"),
        (s1,"Negros Seed Cooperative","Elena Gomez",7,"coop@negrosseed.example","034 709 2211","Talisay City"),
        (s2,"Visayas Farm Inputs","Carlo Tan",4,"hello@vfi.example","034 495 3300","Silay City"),
        (s1,"AgriTools Visayas","Paolo Lim",10,"sales@agritools.example","032 255 8800","Mandaue City, Cebu"),
        (s1,"Western Visayas Agro Chemicals","Grace Uy",6,"orders@wvagrochem.example","033 320 4410","Mandurriao, Iloilo City"),
        (s1,"Bacolod Agrivet Trading","Jerome Sison",3,"sales@bacolodagrivet.example","034 434 6620","Araneta St., Bacolod City"),
        (s3,"Southern Negros Farm Supply","Teresita Moreno",4,"orders@snfarmsupply.example","034 471 2290","Kabankalan City")]]
    products=[(s1,"SD-001","Hybrid corn seeds","Seeds","bag",75000,34,20,"High-yield yellow hybrid corn, 18 kg bag. Suited for wet and dry season planting.",0),
        (s1,"FT-002","Complete fertilizer 14-14-14","Fertilizers","50 kg bag",185000,24,15,"Balanced NPK fertilizer for basal application on rice, corn and vegetables.",0),
        (s1,"SD-003","Certified rice seeds","Seeds","20 kg bag",145000,8,15,"PSB-certified inbred rice seeds with 85% minimum germination.",1),
        (s1,"TL-004","Garden hand sprayer","Tools","piece",42500,14,6,"16-liter knapsack sprayer with adjustable brass nozzle.",3),
        (s1,"FT-005","Organic compost","Fertilizers","25 kg bag",35000,6,10,"Vermicompost-based soil conditioner for organic farms.",0),
        (s1,"IR-006","Drip irrigation kit","Equipment","set",125000,7,3,"Drip line kit covering 500 sq m with filter and connectors.",3),
        (s2,"SG-001","Vegetable seed mix","Seeds","pack",9500,100,10,"Assorted pechay, okra, eggplant and tomato seeds.",2),
        (s2,"FT-007","Organic fertilizer","Fertilizers","bag",55000,30,10,"Chicken-manure based organic fertilizer, 40 kg.",2),
        (s1,"FT-008","Urea 46-0-0","Fertilizers","50 kg bag",160000,22,20,"Nitrogen top-dress fertilizer for leafy growth.",0),
        (s1,"CP-009","Herbicide 1 L","Crop protection","bottle",68000,0,8,"Pre-emergence herbicide for rice and corn. Follow label directions.",0),
        (s2,"TL-010","Bolo knife","Tools","piece",38000,14,5,"Hand-forged carbon steel bolo with wooden handle.",2),
        (s1,"SD-012","Ampalaya seeds","Seeds","pack",18000,40,15,"Bitter gourd hybrid seeds, 50 g pack. Early maturing variety.",1),
        (s1,"FT-013","Ammonium sulfate 21-0-0","Fertilizers","50 kg bag",98000,18,12,"Nitrogen and sulfur fertilizer for rice and sugarcane.",0),
        (s1,"FT-014","Muriate of potash 0-0-60","Fertilizers","50 kg bag",175000,12,8,"Potassium fertilizer for grain filling and fruit quality.",0),
        (s1,"CP-015","Insecticide 1 L","Crop protection","bottle",52000,16,6,"Cypermethrin-based insecticide for stem borers and armyworms.",4),
        (s1,"CP-016","Fungicide 1 kg","Crop protection","pack",45000,4,8,"Mancozeb wettable powder for leaf spot and blight.",4),
        (s1,"AV-017","Hog grower feeds","Feeds","50 kg sack",168000,25,10,"Complete grower ration for hogs from 25 to 60 kg.",5),
        (s1,"AV-018","Layer mash","Feeds","50 kg sack",152000,9,10,"Complete feed for laying hens, 17% protein.",5),
        (s1,"TL-019","Pruning shears","Tools","piece",32000,20,5,"Bypass pruning shears with carbon steel blades.",3),
        (s1,"EQ-020","Water hose 1 in, 50 m","Equipment","roll",210000,5,2,"Heavy-duty HDPE irrigation hose, 1 inch, 50 m roll.",3),
        (s1,"SD-021","Tomato seeds","Seeds","pack",26000,30,10,"Heat-tolerant hybrid tomato seeds, 10 g pack.",1),
        (s3,"KB-001","Hybrid corn seeds","Seeds","bag",76000,40,15,"High-yield yellow hybrid corn, 18 kg bag.",6),
        (s3,"KB-002","Complete fertilizer 14-14-14","Fertilizers","50 kg bag",186000,30,12,"Balanced NPK fertilizer for basal application.",6),
        (s3,"KB-003","Urea 46-0-0","Fertilizers","50 kg bag",161000,26,12,"Nitrogen top-dress fertilizer.",6),
        (s3,"KB-004","Knapsack sprayer","Tools","piece",43000,8,4,"16-liter knapsack sprayer.",6)]
    lids=[]
    for sid,sku,name,cat,unit,price,qty,thr,desc,sup in products:
        lid=insert_id(c,"INSERT INTO listings(store_id,sku,name,category,unit,price,on_hand,threshold,description,supplier_id) VALUES(?,?,?,?,?,?,?,?,?,?)",(sid,sku,name,cat,unit,price,qty,thr,desc,suppliers[sup]))
        lids.append(lid)
        if qty: c.execute("INSERT INTO movements(listing_id,delta,kind,source,actor,reason,created) VALUES(?,?,?,?,?,?,?)",(lid,qty,"Opening","Opening balance","System","Opening stock count",stamp(200)))
    def make_po(sid,sup,lines,status,eta,days,received=False):
        qty=sum(q for _,q,_ in lines)
        pid=insert_id(c,"INSERT INTO pos(store_id,supplier_id,listing_id,qty,cost,received,status,eta,created) VALUES(?,?,?,?,?,?,?,?,?)",(sid,sup,lines[0][0],qty,lines[0][2],qty if received else 0,status,eta,stamp(days)))
        for lid,q,cost in lines:
            line=insert_id(c,"INSERT INTO po_lines(po_id,listing_id,qty,cost,received) VALUES(?,?,?,?,?)",(pid,lid,q,cost,q if received else 0))
            if received:
                rid=insert_id(c,"INSERT INTO receipts(po_id,accepted,rejected,lot,expiry,reason,created,line_id) VALUES(?,?,?,?,?,?,?,?)",(pid,q,0,"LOT-"+str(pid*100+line),"","",stamp(days-3),line))
                move(c,{"name":staff_name},{"id":lid},q,"Receipt",f"REC-{rid}",at=stamp(days-3))
        return pid
    today=datetime.date.today()
    stamp_date=lambda d:str(today-datetime.timedelta(days=d))
    make_po(s1,suppliers[1],[(lids[2],50,110000),(lids[0],40,58000)],"Approved",str(today+datetime.timedelta(days=4)),2)
    make_po(s1,suppliers[0],[(lids[1],20,150000),(lids[8],30,130000)],"Received",str(today-datetime.timedelta(days=6)),12,True)
    make_po(s1,suppliers[0],[(lids[4],40,25000)],"Draft",str(today+datetime.timedelta(days=7)),0)
    make_po(s1,suppliers[4],[(lids[15],30,36000),(lids[9],24,54000)],"Approved",str(today+datetime.timedelta(days=5)),1)
    make_po(s1,suppliers[5],[(lids[17],20,125000)],"Draft",str(today+datetime.timedelta(days=3)),0)
    make_po(s2,suppliers[2],[(lids[7],25,40000)],"Approved",str(today+datetime.timedelta(days=3)),1)
    def make_order(fid,items,fulfillment,status,days,sid=s1,paid=False):
        contact,address=farmer_info[fid]
        if fulfillment=="Pickup": address=""
        total=sum(products[i][5]*q for i,q in items)
        done=stamp(days) if status=="Completed" else None
        oid=insert_id(c,"INSERT INTO orders(store_id,farmer_id,status,fulfillment,payment_method,payment_status,contact,address,total,created,updated,completed_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",(sid,fid,status,fulfillment,"Cash" if days%2 else "Bank transfer","Paid" if paid else "Unpaid",contact,address,total,stamp(days,4),stamp(days),done))
        for i,q in items:
            p=products[i]
            c.execute("INSERT INTO order_lines(order_id,listing_id,name,sku,unit,qty,price) VALUES(?,?,?,?,?,?,?)",(oid,lids[i],p[2],p[1],p[4],q,p[5]))
            if status=="Completed": move(c,{"name":staff_name},{"id":lids[i]},-q,"Issue",f"ORD-{oid}","Handover",at=done)
            elif status!="Cancelled": c.execute("UPDATE listings SET reserved=reserved+? WHERE id=?",(q,lids[i]))
        flow=["Submitted","Confirmed","Ready"]+(["Dispatched"] if fulfillment=="Delivery" else [])+["Completed"]
        steps=flow[:flow.index(status)+1] if status in flow else ["Submitted",status]
        for n,st in enumerate(steps):
            c.execute("INSERT INTO order_events(order_id,status,note,actor,created) VALUES(?,?,?,?,?)",(oid,st,"","System",stamp(days,max(0,4-n))))
        return oid
    # Six months of sales, each month restocked by received purchase orders,
    # so reports and the demand forecast have history to work from.
    import random
    rng=random.Random(7)
    def history(sid,sellable,people,staple,from_day=15):
        for bucket in range(5,-1,-1):
            days_in=[d for d in range(from_day,180,2 if sid==s1 else 4) if (d-from_day)//28==bucket]
            if not days_in: continue
            season=1.6 if bucket<=1 else 1.0
            batch=[]
            for d in days_in:
                picks=rng.sample(sellable,rng.choice([1,1,2,2,3]))
                items=[(i,max(1,int(rng.choice([1,1,2,2,3,4])*(season if i in staple else 1)))) for i in picks]
                batch.append((d,rng.choice(people),items,rng.choice(["Pickup","Pickup","Delivery"])))
            need={}
            for _,_,items,_ in batch:
                for i,q in items: need[i]=need.get(i,0)+q
            by_supplier={}
            for i,q in need.items(): by_supplier.setdefault(products[i][9],[]).append((lids[i],q,products[i][5]*8//10))
            for sup,lines in by_supplier.items():
                make_po(sid,suppliers[sup],lines,"Received",stamp_date(max(days_in)+1),max(days_in)+5,True)
            for d,fid,items,ful in batch: make_order(fid,items,ful,"Completed",d,sid=sid,paid=True)
    history(s1,[0,1,2,3,4,5,8,11,12,13,14,16,17,18,20],buyers,(0,1,2,8,12,13))
    history(s3,[21,22,23,24],[cust[5],cust[2]],(21,22,23))
    # The last two weeks, for the dashboard charts.
    recent=[(1,users["farmer"],[(0,2),(3,1)],"Pickup"),(2,cust[0],[(1,1),(12,2)],"Delivery"),(3,users["farmer"],[(8,2)],"Pickup"),(4,cust[1],[(0,3),(5,1)],"Delivery"),(5,cust[3],[(16,2)],"Pickup"),(6,cust[2],[(13,1),(14,1)],"Pickup"),(8,users["farmer"],[(1,2),(8,1)],"Pickup"),(8,cust[0],[(3,2)],"Pickup"),(9,users["farmer"],[(0,1),(20,2)],"Delivery"),(10,cust[1],[(17,3)],"Pickup"),(11,users["farmer"],[(5,1),(1,1)],"Pickup"),(12,cust[3],[(11,4),(18,1)],"Pickup"),(13,cust[0],[(8,3)],"Pickup")]
    for days,fid,items,ful in recent: make_order(fid,items,ful,"Completed",days,paid=True)
    make_order(users["farmer"],[(1,1)],"Pickup","Submitted",0)
    make_order(cust[1],[(0,2),(8,1)],"Delivery","Confirmed",0)
    make_order(cust[3],[(16,2),(12,1)],"Pickup","Submitted",0)
    make_order(users["farmer"],[(5,1)],"Delivery","Ready",1)
    o2=make_order(cust[0],[(3,1)],"Delivery","Dispatched",1)
    c.execute("UPDATE orders SET courier=?,vehicle=?,delivery_eta=?,dispatched_at=? WHERE id=?",("Store truck · Ben Ramos","ABC 1234",str(today),stamp(0,2),o2))
    make_order(cust[4],[(6,4)],"Pickup","Confirmed",0,sid=s2)
    low=c.execute("SELECT COUNT(*) AS n FROM listings WHERE store_id=? AND on_hand-reserved<=threshold",(s1,)).fetchone()["n"]
    notify(c,users["farmer"],"Welcome to AgriGrow. Browse supplies from stores near you.")
    notify(c,users["manager"],f"{low} products at AgriGrow Bacolod are at or below their low-stock level.")
    notify(c,users["staff"],"2 purchase orders are expected this week. Check Receiving when they arrive.")

SEED_TABLES=("stores","users","suppliers","listings","pos","po_lines","receipts","orders",
    "order_lines","order_events","movements","audit","notifications")
def seed_enabled():
    return os.environ.get("AGRIGROW_SEED_DATA","1").lower() not in ("0","false","no")
def seed_postgres(c):
    """Load the starting data into an empty Supabase schema in a few round trips.
    The data is built with seed() in memory, then copied table by table with the same ids."""
    mem=sqlite3.connect(":memory:"); mem.row_factory=sqlite3.Row
    mem.executescript(SQLITE_SCHEMA)
    seed(mem)
    for table in SEED_TABLES:
        target={r["column_name"] for r in c.execute("SELECT column_name FROM information_schema.columns WHERE table_schema='agrigrow' AND table_name=?",(table,))}
        cols=[r["name"] for r in mem.execute(f"PRAGMA table_info({table})") if r["name"] in target]
        data=[tuple(r[k] for k in cols) for r in mem.execute(f"SELECT {','.join(cols)} FROM {table} ORDER BY id")]
        if not data: continue
        # Table and column names come from the fixed list above and the database catalog.
        with c.conn.cursor() as cur:
            cur.executemany(f"INSERT INTO agrigrow.{table}({','.join(cols)}) VALUES({','.join(['%s']*len(cols))})",data)
        # Move the id sequence past the copied rows. nextval needs only USAGE, so this
        # also works for the least-privilege agrigrow_app login.
        top=max(r[0] for r in data)
        c.execute(f"SELECT max(nextval(pg_get_serial_sequence('agrigrow.{table}','id'))) AS n FROM generate_series(1,?)",(top,))
    mem.close()

def init():
    if backend() == "supabase":
        if os.environ.get("AGRIGROW_AUTO_MIGRATE","").lower() in ("1","true","yes"):
            apply_schema()
        with db() as c:
            c.execute("SELECT id FROM stores LIMIT 1")
        if seed_enabled():
            # The write transaction holds the shared write lock, so only one
            # instance loads the data when several start at once.
            with db(True) as c:
                if not c.execute("SELECT id FROM users LIMIT 1").fetchone(): seed_postgres(c)
        with db(True) as c:
            ensure_password_row(c)
            sync_seed_accounts(c)
        return
    DB.parent.mkdir(parents=True,exist_ok=True)
    with db(True) as c:
        c.executescript(SQLITE_SCHEMA)
        for table,cols in SQLITE_COLUMNS.items():
            have={r["name"] for r in c.execute(f"PRAGMA table_info({table})")}
            for name,decl in cols:
                if name not in have: c.execute(f"ALTER TABLE {table} ADD COLUMN {name} {decl}")
        backfill_po_lines(c)
        if seed_enabled() and not c.execute("SELECT COUNT(*) FROM users").fetchone()[0]: seed(c)
        ensure_password_row(c)
        sync_seed_accounts(c)

def apply_schema():
    """Create or upgrade the agrigrow schema with the owner connection in DATABASE_URL."""
    import psycopg
    with psycopg.connect(os.environ["DATABASE_URL"],autocommit=True,prepare_threshold=None) as conn:
        conn.execute((ROOT/"supabase_schema.sql").read_text(),prepare=False)
# Startup state: a database problem must not take the whole site down, so the
# error is kept for /api/v1/health and setup is retried on a later request.
STARTUP={"ready":None,"running":False,"error":None,"tried":0.0}
def ensure_init():
    key=(backend(),str(DB))
    if STARTUP["ready"]==key or STARTUP["running"]: return
    if STARTUP["error"] and time.monotonic()-STARTUP["tried"]<20:
        raise DatabaseUnavailableError(STARTUP["error"])
    STARTUP["running"]=True; STARTUP["tried"]=time.monotonic()
    try:
        init(); STARTUP["ready"]=key; STARTUP["error"]=None
    except Exception as exc:
        import traceback; traceback.print_exc()
        STARTUP["error"]=startup_message(exc)
        raise DatabaseUnavailableError(STARTUP["error"]) from exc
    finally:
        STARTUP["running"]=False
def startup_message(exc):
    text=str(exc).splitlines()[0] if str(exc) else type(exc).__name__
    if "://" in text or "password" in text.lower(): text=type(exc).__name__  # never echo a connection string
    return f"Database setup failed: {text}"
@asynccontextmanager
async def lifespan(app):
    try: ensure_init()
    except Exception: pass  # reported by /api/v1/health; pages still load
    yield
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
    detail=STARTUP["error"] or "Database temporarily unavailable. Please retry."
    return JSONResponse(status_code=503,content={"detail":detail})
@app.exception_handler(DatabaseIntegrityError)
async def db_integrity(request, exc):
    return JSONResponse(status_code=409,content={"detail":"Operation conflicts with database constraints."})
@app.get("/api/v1/config")
def public_config():
    # "connect": the site has no database yet; "password": accounts wait for their starting password.
    if demo_fallback(): setup="connect"
    else: setup="" if accounts_ready() else "password"
    return {"setup":setup,"accounts_ready":setup==""}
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

# Demo mode on Vercel keeps a separate throwaway database in each server instance,
# so a session saved by one instance is unknown to the next. Demo tokens carry the
# user and expiry with a signature, and any instance can restore the session row.
DEMO_TOKEN_KEY=(os.environ.get("AGRIGROW_SECRET") or "agrigrow-demo-sessions").encode()
def demo_token(uid,expires):
    body=f"{uid}.{int(expires.timestamp())}"
    sig=hmac.new(DEMO_TOKEN_KEY,body.encode(),hashlib.sha256).hexdigest()[:32]
    return f"d.{body}.{sig}.{secrets.token_urlsafe(8)}"
def restore_demo_session(c,raw,hashed):
    parts=raw.split(".")
    if len(parts)!=5 or parts[0]!="d": return
    body=f"{parts[1]}.{parts[2]}"
    sig=hmac.new(DEMO_TOKEN_KEY,body.encode(),hashlib.sha256).hexdigest()[:32]
    if not hmac.compare_digest(sig,parts[3]) or not parts[1].isdigit() or not parts[2].isdigit(): return
    expires=datetime.datetime.fromtimestamp(int(parts[2]),datetime.timezone.utc)
    if expires<=datetime.datetime.now(datetime.timezone.utc): return
    if c.execute("SELECT 1 FROM sessions WHERE token=?",(hashed,)).fetchone(): return
    if not c.execute("SELECT 1 FROM users WHERE id=?",(int(parts[1]),)).fetchone(): return
    c.execute("INSERT INTO sessions VALUES(?,?,?)",(hashed,int(parts[1]),expires.isoformat()))
def auth(authorization:str|None=Header(None)):
    if not authorization or not authorization.startswith("Bearer "): fail(401,"Sign in required")
    token=hashlib.sha256(authorization[7:].encode()).hexdigest()
    if demo_fallback():
        with db(True) as c: restore_demo_session(c,authorization[7:],token)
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
    o["lines"]=rows(c,"SELECT * FROM order_lines WHERE order_id=?",(id,))
    o["events"]=rows(c,"SELECT status,note,actor,created FROM order_events WHERE order_id=? ORDER BY id",(id,))
    o["store_name"]=c.execute("SELECT name FROM stores WHERE id=?",(o["store_id"],)).fetchone()["name"]
    farmer=c.execute("SELECT name FROM users WHERE id=?",(o["farmer_id"],)).fetchone()
    o["farmer_name"]=farmer["name"] if farmer else ""
    return o
def event(c,u,order_id,status,note=""):
    c.execute("INSERT INTO order_events(order_id,status,note,actor,created) VALUES(?,?,?,?,?)",(order_id,status,str(note or "")[:500],u["name"],now()))
def notify_store(c,sid,msg):
    for r in rows(c,"SELECT id FROM users WHERE store_id=? AND active=1 AND role IN ('manager','staff')",(sid,)): notify(c,r["id"],msg)
def po(c,id,sid):
    p=one(c,"SELECT p.*,l.name AS product,l.sku,s.name AS supplier FROM pos p JOIN listings l ON l.id=p.listing_id JOIN suppliers s ON s.id=p.supplier_id WHERE p.id=? AND p.store_id=?",(integer(id,"PO ID",1),sid))
    p["lines"]=rows(c,"SELECT pl.id,pl.listing_id,pl.qty,pl.cost,pl.received,pl.qty-pl.received AS outstanding,l.name AS product,l.sku,l.unit FROM po_lines pl JOIN listings l ON l.id=pl.listing_id WHERE pl.po_id=? ORDER BY pl.id",(p["id"],))
    p["total_cost"]=sum(x["qty"]*x["cost"] for x in p["lines"])
    if len(p["lines"])>1: p["product"]=f'{p["lines"][0]["product"]} +{len(p["lines"])-1} more'
    return p
def redact_cost(p):
    p.pop("cost",None); p.pop("total_cost",None)
    for line in p.get("lines",[]): line.pop("cost",None)
    return p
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
        find="SELECT * FROM users WHERE email=? AND active=1 AND (role NOT IN ('manager','staff') OR EXISTS(SELECT 1 FROM stores st WHERE st.id=users.store_id AND st.active=1))"
        u=c.execute(find,(email,)).fetchone()
        if u and u["hash"]==UNSET_HASH and sync_seed_accounts(c):
            u=c.execute(find,(email,)).fetchone()
        # Equal-cost password derivation for unknown or disabled users.
        # Accounts without a usable password (waiting for the starting password, or
        # customer records) are checked against a dummy salt and always fail.
        salt=u["hash"].split("$")[0] if u and "$" in u["hash"] else "00000000000000000000000000000000"
        candidate=password(data.password,salt)
        if not u or not hmac.compare_digest(u["hash"],candidate):
            invalid=True
            count=row["count"]+1 if row and row["window_start"]>current-300 else 1
            start=row["window_start"] if count>1 else current
            c.execute("INSERT INTO auth_attempts(key,count,window_start) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET count=excluded.count,window_start=excluded.window_start",(attempt_key,count,start))
        else:
            c.execute("DELETE FROM auth_attempts WHERE key=?",(attempt_key,))
            c.execute("DELETE FROM sessions WHERE expires<=?",(now(),))
            expires=datetime.datetime.now(datetime.timezone.utc)+datetime.timedelta(hours=8)
            token=demo_token(u["id"],expires) if demo_fallback() else secrets.token_urlsafe(32)
            c.execute("INSERT INTO sessions VALUES(?,?,?)",(hashlib.sha256(token.encode()).hexdigest(),u["id"],expires.isoformat()))
    if invalid: fail(401,"Invalid credentials")
    return {"token":token}

@app.post("/api/v1/auth/sign-in")
def signin(data:Credentials,request:Request):
    return sign_in(data,request)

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
        if "$" not in stored or not hmac.compare_digest(stored,password(data.current_password,stored.split("$")[0])):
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
        extra=one(c,"SELECT phone,address FROM users WHERE id=?",(u["id"],)); result.update(extra)
        result["unread"]=c.execute("SELECT COUNT(*) AS n FROM notifications WHERE user_id=? AND read=0",(u["id"],)).fetchone()["n"]
        if u["store_id"]:
            result["store_name"]=one(c,"SELECT name FROM stores WHERE id=?",(u["store_id"],))["name"]
        return result
@app.get("/api/v1/listings")
def browse(q:str="",category:str="",store_id:int=0,u=Depends(auth)):
    with authorized_db(u) as c:
        return rows(c,"SELECT l.id,l.store_id,l.sku,l.name,l.category,l.unit,l.price,l.description,l.on_hand-l.reserved AS available,s.name AS store_name,s.location AS store_location FROM listings l JOIN stores s ON s.id=l.store_id WHERE l.active=1 AND s.active=1 AND (LOWER(l.name) LIKE LOWER(?) OR LOWER(l.sku) LIKE LOWER(?)) AND (?='' OR l.category=?) AND (?=0 OR l.store_id=?) ORDER BY l.name",("%"+q+"%","%"+q+"%",category,category,store_id,store_id))
@app.get("/api/v1/listings/{id}")
def listing_detail(id:int,u=Depends(auth)):
    with authorized_db(u) as c:
        r=one(c,"SELECT l.id,l.store_id,l.sku,l.name,l.category,l.unit,l.price,l.description,l.on_hand-l.reserved AS available,s.name AS store_name,s.location AS store_location,s.contact AS store_contact,s.hours AS store_hours FROM listings l JOIN stores s ON s.id=l.store_id WHERE l.id=? AND l.active=1 AND s.active=1",(id,))
        r["related"]=rows(c,"SELECT id,name,price,unit,category,on_hand-reserved AS available FROM listings WHERE store_id=? AND category=? AND id<>? AND active=1 ORDER BY name LIMIT 4",(r["store_id"],r["category"],id))
        return r
@app.get("/api/v1/stores")
def store_directory(u=Depends(auth)):
    with authorized_db(u) as c:
        return rows(c,"SELECT s.id,s.name,s.location,s.contact,s.hours,(SELECT COUNT(*) FROM listings l WHERE l.store_id=s.id AND l.active=1) AS products FROM stores s WHERE s.active=1 ORDER BY s.name")
@app.get("/api/v1/inventory")
def inventory(u=Depends(auth)):
    sid=store(u)
    with authorized_db(u) as c: return rows(c,"SELECT *,on_hand-reserved AS available FROM listings WHERE store_id=? ORDER BY name",(sid,))
@app.get("/api/v1/inventory/{id}/movements")
def ledger(id:int,u=Depends(auth)):
    with authorized_db(u) as c:
        listing(c,id,store(u)); return rows(c,"SELECT * FROM movements WHERE listing_id=? ORDER BY id DESC",(id,))
@app.post("/api/v1/listings")
def create_listing(p:dict,u=Depends(auth)):
    require(u,"manager"); sid=store(u)
    with authorized_db(u,True) as c:
        try:
            supplier_id=p.get("supplier_id") or None
            if supplier_id is not None: supplier_id=one(c,"SELECT id FROM suppliers WHERE id=? AND store_id=?",(integer(supplier_id,"Supplier",1),sid))["id"]
            id=insert_id(c, "INSERT INTO listings(store_id,sku,name,category,unit,price,threshold,description,supplier_id) VALUES(?,?,?,?,?,?,?,?,?)",(sid,string(p.get("sku"),"SKU"),string(p.get("name"),"Name"),string(p.get("category"),"Category"),string(p.get("unit"),"Unit"),integer(p.get("price"),"Price"),integer(p.get("threshold"),"Threshold"),optional_text(p.get("description",""),"Description"),supplier_id))
            opening=p.get("opening_stock",0)
            if opening: move(c,u,{"id":id},integer(opening,"Opening stock",1),"Opening","New listing","Opening balance")
        except (sqlite3.IntegrityError, DatabaseIntegrityError): fail(409,"SKU already exists")
        audit(c,u,sid,"Listing",id,"Created"); return listing(c,id,sid)
@app.patch("/api/v1/listings/{id}")
def update_listing(id:int,p:dict,u=Depends(auth)):
    require(u,"manager"); sid=store(u)
    with authorized_db(u,True) as c:
        l=listing(c,id,sid)
        price=integer(p.get("price",l["price"]),"Price"); threshold=integer(p.get("threshold",l["threshold"]),"Threshold")
        active=p.get("active",l["active"])
        if type(active)!=int or active not in (0,1): fail(422,"Invalid active status")
        name=string(p.get("name",l["name"]),"Name"); sku=string(p.get("sku",l["sku"]),"SKU")
        category=string(p.get("category",l["category"]),"Category"); unit=string(p.get("unit",l["unit"]),"Unit")
        description=optional_text(p.get("description",l.get("description") or ""),"Description")
        supplier_id=p.get("supplier_id",l.get("supplier_id"))
        if supplier_id in ("",0): supplier_id=None
        if supplier_id is not None: supplier_id=one(c,"SELECT id FROM suppliers WHERE id=? AND store_id=?",(integer(supplier_id,"Supplier",1),sid))["id"]
        try: c.execute("UPDATE listings SET price=?,threshold=?,active=?,name=?,sku=?,category=?,unit=?,description=?,supplier_id=? WHERE id=?",(price,threshold,active,name,sku,category,unit,description,supplier_id,id))
        except (sqlite3.IntegrityError, DatabaseIntegrityError): fail(409,"SKU already exists")
        audit(c,u,sid,"Listing",id,"Updated"); return listing(c,id,sid)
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
            return listing(c,id,sid)
        return once(c,u,f"adjust:{id}",key,p,run)
@app.get("/api/v1/suppliers")
def suppliers(u=Depends(auth)):
    require(u,"manager")
    with authorized_db(u) as c: return rows(c,"SELECT s.*,(SELECT COUNT(*) FROM pos p WHERE p.supplier_id=s.id AND p.status IN ('Approved','Partial')) AS open_pos,(SELECT COUNT(*) FROM listings l WHERE l.supplier_id=s.id) AS products FROM suppliers s WHERE s.store_id=? ORDER BY s.name",(store(u),))
@app.post("/api/v1/suppliers")
def supplier_create(p:dict,u=Depends(auth)):
    require(u,"manager")
    with authorized_db(u,True) as c:
        id=insert_id(c, "INSERT INTO suppliers(store_id,name,contact,lead_days,email,phone,address) VALUES(?,?,?,?,?,?,?)",(store(u),string(p.get("name"),"Name"),str(p.get("contact",""))[:500],integer(p.get("lead_days"),"Lead days"),optional_text(p.get("email",""),"Email"),optional_text(p.get("phone",""),"Phone"),optional_text(p.get("address",""),"Address")))
        audit(c,u,store(u),"Supplier",id,"Created"); return {"id":id}
@app.get("/api/v1/suppliers/{id}")
def supplier_detail(id:int,u=Depends(auth)):
    require(u,"manager"); sid=store(u)
    with authorized_db(u) as c:
        s=one(c,"SELECT * FROM suppliers WHERE id=? AND store_id=?",(id,sid))
        s["products"]=rows(c,"SELECT id,name,sku,unit,on_hand-reserved AS available,threshold FROM listings WHERE supplier_id=? AND store_id=? ORDER BY name",(id,sid))
        s["purchase_orders"]=[po(c,x["id"],sid) for x in rows(c,"SELECT id FROM pos WHERE supplier_id=? AND store_id=? ORDER BY id DESC LIMIT 20",(id,sid))]
        done=[p for p in s["purchase_orders"] if p["status"]=="Received"]
        s["stats"]={"orders":len(s["purchase_orders"]),"received":len(done),"spend":sum(p["total_cost"] for p in s["purchase_orders"] if p["status"]!="Draft"),
            "rejected":c.execute("SELECT COALESCE(SUM(r.rejected),0) AS n FROM receipts r JOIN pos p ON p.id=r.po_id WHERE p.supplier_id=? AND p.store_id=?",(id,sid)).fetchone()["n"]}
        return s
@app.patch("/api/v1/suppliers/{id}")
def supplier_update(id:int,p:dict,u=Depends(auth)):
    require(u,"manager"); sid=store(u)
    with authorized_db(u,True) as c:
        s=one(c,"SELECT * FROM suppliers WHERE id=? AND store_id=?",(id,sid))
        active=p.get("active",s["active"])
        if type(active)!=int or active not in (0,1): fail(422,"Invalid active status")
        c.execute("UPDATE suppliers SET name=?,contact=?,lead_days=?,email=?,phone=?,address=?,active=? WHERE id=?",(string(p.get("name",s["name"]),"Name"),optional_text(p.get("contact",s["contact"] or ""),"Contact"),integer(p.get("lead_days",s["lead_days"]),"Lead days"),optional_text(p.get("email",s["email"]),"Email"),optional_text(p.get("phone",s["phone"]),"Phone"),optional_text(p.get("address",s["address"]),"Address"),active,id))
        audit(c,u,sid,"Supplier",id,"Updated"); return one(c,"SELECT * FROM suppliers WHERE id=?",(id,))
@app.get("/api/v1/purchase-orders")
def pos(u=Depends(auth)):
    sid=store(u)
    with authorized_db(u) as c:
        ids=rows(c,"SELECT id FROM pos WHERE store_id=? ORDER BY id DESC",(sid,))
        result=[po(c,x["id"],sid) for x in ids]
        if u["role"]=="staff":
            for r in result: redact_cost(r)
        return result
@app.get("/api/v1/purchase-orders/{id}")
def po_detail(id:int,u=Depends(auth)):
    sid=store(u)
    with authorized_db(u) as c:
        result=po(c,id,sid)
        history=rows(c,"SELECT r.id,r.line_id,r.accepted,r.rejected,r.lot,r.expiry,r.reason,r.created,l.name AS product FROM receipts r LEFT JOIN po_lines pl ON pl.id=r.line_id LEFT JOIN listings l ON l.id=pl.listing_id WHERE r.po_id=? ORDER BY r.id DESC",(id,))
        result["outstanding"]=result["qty"]-result["received"]
        result["rejected_total"]=sum(r["rejected"] for r in history)
        result["history_reconciled"]=sum(r["accepted"] for r in history)==result["received"]
        result["receipt_history"]=history
        if u["role"]=="staff": redact_cost(result)
        return result
@app.post("/api/v1/purchase-orders")
def create_po(p:dict,u=Depends(auth)):
    require(u,"manager"); sid=store(u)
    with authorized_db(u,True) as c:
        supplier=one(c,"SELECT id FROM suppliers WHERE id=? AND store_id=? AND active=1",(integer(p.get("supplier_id"),"Supplier",1),sid))
        raw=p.get("lines")
        if raw is None: raw=[{"listing_id":p.get("listing_id"),"qty":p.get("qty"),"cost":p.get("cost")}]
        if not isinstance(raw,list) or not 1<=len(raw)<=50: fail(422,"A purchase order needs 1 to 50 lines")
        lines=[]; seen=set()
        for item in raw:
            if not isinstance(item,dict): fail(422,"Invalid purchase order line")
            l=listing(c,integer(item.get("listing_id"),"Listing",1),sid)
            if l["id"] in seen: fail(422,"Each product can appear once per purchase order")
            seen.add(l["id"]); lines.append((l,integer(item.get("qty"),"Quantity",1),integer(item.get("cost"),"Cost")))
        eta=string(p.get("eta"),"Expected date")
        try: parse_date(eta)
        except ValueError: fail(422,"Invalid expected date")
        notes=optional_text(p.get("notes",""),"Notes")
        id=insert_id(c, "INSERT INTO pos(store_id,supplier_id,listing_id,qty,cost,eta,created,notes) VALUES(?,?,?,?,?,?,?,?)",(sid,supplier["id"],lines[0][0]["id"],sum(q for _,q,_ in lines),lines[0][2],eta,now(),notes))
        for l,qty,cost in lines:
            c.execute("INSERT INTO po_lines(po_id,listing_id,qty,cost) VALUES(?,?,?,?)",(id,l["id"],qty,cost))
        audit(c,u,sid,"PO",id,"Drafted"); return po(c,id,sid)
@app.post("/api/v1/purchase-orders/{id}/approve")
def approve(id:int,u=Depends(auth)):
    require(u,"manager"); sid=store(u)
    with authorized_db(u,True) as c:
        p=po(c,id,sid)
        if p["status"]!="Draft": fail(409,"Only drafts can be approved")
        c.execute("UPDATE pos SET status='Approved' WHERE id=?",(id,)); audit(c,u,sid,"PO",id,"Approved")
        notify_store(c,sid,f"PO-{id:04d} approved. Expected {p['eta']}.")
        return po(c,id,sid)
@app.post("/api/v1/purchase-orders/{id}/cancel")
def cancel_po(id:int,u=Depends(auth)):
    require(u,"manager"); sid=store(u)
    with authorized_db(u,True) as c:
        p=po(c,id,sid)
        if p["status"]!="Draft": fail(409,"Only draft purchase orders can be deleted")
        c.execute("DELETE FROM po_lines WHERE po_id=?",(id,)); c.execute("DELETE FROM pos WHERE id=?",(id,))
        audit(c,u,sid,"PO",id,"Draft deleted"); return {"ok":True}
@app.post("/api/v1/purchase-orders/{id}/receipts")
def receive(id:int,p:dict,u=Depends(auth),key:str|None=Header(None,alias="Idempotency-Key")):
    sid=store(u)
    with authorized_db(u,True) as c:
        # Scope even cached idempotency responses to the actor's current store.
        o=po(c,id,sid)
        def run():
            if o["status"] not in ("Approved","Partial"): fail(409,"PO is not open for receipt")
            entries=p.get("lines")
            if entries is None:
                line_id=p.get("line_id")
                if line_id is None:
                    if len(o["lines"])!=1: fail(422,"Choose the purchase order line being received")
                    line_id=o["lines"][0]["id"]
                entries=[{**p,"line_id":line_id}]
            if not isinstance(entries,list) or not entries: fail(422,"Receipt lines required")
            lot=optional_text(p.get("lot",""),"Lot reference")
            expiry=optional_text(p.get("expiry",""),"Expiry date")
            if expiry:
                try: parse_date(expiry)
                except ValueError: fail(422,"Invalid expiry date")
            posted=[]; total_accepted=0
            for entry in entries:
                if not isinstance(entry,dict): fail(422,"Invalid receipt line")
                line=next((x for x in o["lines"] if x["id"]==entry.get("line_id")),None)
                if not line: fail(404,"Purchase order line not found")
                accepted=integer(entry.get("accepted",0),"Accepted"); rejected=integer(entry.get("rejected",0),"Rejected")
                if accepted+rejected==0:
                    if len(entries)==1: fail(409,"Receipt exceeds outstanding quantity or is empty")
                    continue
                if accepted+rejected>line["outstanding"]: fail(409,"Receipt exceeds outstanding quantity or is empty")
                reason=entry.get("reason",p.get("reason",""))
                reason=string(reason,"Rejection reason") if rejected else optional_text(reason,"Receipt notes")
                rid=insert_id(c, "INSERT INTO receipts(po_id,accepted,rejected,lot,expiry,reason,created,line_id) VALUES(?,?,?,?,?,?,?,?)",(id,accepted,rejected,lot,expiry,reason,now(),line["id"]))
                if accepted:
                    move(c,u,listing(c,line["listing_id"],sid),accepted,"Receipt",f"REC-{rid}",reason)
                    c.execute("UPDATE po_lines SET received=received+? WHERE id=?",(accepted,line["id"]))
                posted.append(rid); total_accepted+=accepted
            if not posted: fail(409,"Receipt exceeds outstanding quantity or is empty")
            received=o["received"]+total_accepted
            c.execute("UPDATE pos SET received=?,status=? WHERE id=?",(received,"Received" if received==o["qty"] else "Partial",id))
            audit(c,u,sid,"PO",id,"Receipt posted",str(p.get("reason",""))[:500]); result=po(c,id,sid)
            result["receipt_id"]=posted[0]; result["receipt_ids"]=posted
            result["outstanding"]=result["qty"]-result["received"]
            if u["role"]=="staff": redact_cost(result)
            return result
        result=once(c,u,f"receipt:{id}",key,p,run)
        # Replays may have been recorded while the actor had a different role.
        if u["role"]=="staff": redact_cost(result)
        return result
@app.get("/api/v1/orders")
def orders(u=Depends(auth)):
    with authorized_db(u) as c:
        if u["role"]=="farmer": ids=rows(c,"SELECT id FROM orders WHERE farmer_id=? ORDER BY id DESC",(u["id"],))
        else: ids=rows(c,"SELECT id FROM orders WHERE store_id=? ORDER BY id DESC",(store(u),))
        return [order(c,x["id"],u) for x in ids]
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
            audit(c,u,sid,"Order",id,"Submitted"); notify(c,u["id"],f"Order ORD-{id:04d} submitted.")
            event(c,u,id,"Submitted",p.get("notes",""))
            notify_store(c,sid,f"New order ORD-{id:04d} from {u['name']} ({fulfillment.lower()}).")
            return order(c,id,u)
        return once(c,u,"submit_order",key,p,run)
@app.post("/api/v1/orders/{id}/{action}")
def transition(id:int,action:str,p:dict,u=Depends(auth),key:str|None=Header(None,alias="Idempotency-Key")):
    with authorized_db(u,True) as c:
        # Check the action permission and order ownership/store in this
        # transaction, before idempotency lookup. Do not repeat the status
        # preconditions on a replay: the original operation may have advanced it.
        if action in ("confirm","prepare","dispatch","handover","payment"):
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
                if status not in ("Submitted","Confirmed","Ready","Dispatched"): fail(409,"Order already issued or closed")
                reason=string(p.get("reason"),"Cancellation reason")
                for l in o["lines"]: c.execute("UPDATE listings SET reserved=reserved-? WHERE id=?",(l["qty"],l["listing_id"]))
                target="Cancelled"
            elif action=="confirm":
                if status!="Submitted": fail(409,"Invalid status transition")
                target="Confirmed"
            elif action=="prepare":
                if status!="Confirmed": fail(409,"Invalid status transition")
                target="Ready"
            elif action=="dispatch":
                if status!="Ready" or o["fulfillment"]!="Delivery": fail(409,"Only ready delivery orders can be dispatched")
                courier=string(p.get("courier"),"Driver / courier"); vehicle=optional_text(p.get("vehicle",""),"Vehicle")
                eta=optional_text(p.get("delivery_eta",""),"Delivery date")
                if eta:
                    try: parse_date(eta)
                    except ValueError: fail(422,"Invalid delivery date")
                c.execute("UPDATE orders SET courier=?,vehicle=?,delivery_eta=?,dispatched_at=? WHERE id=?",(courier,vehicle,eta,now(),id))
                target="Dispatched"; reason=courier+(" · "+vehicle if vehicle else "")
            elif action=="handover":
                if status not in ("Ready","Dispatched"): fail(409,"Order not ready")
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
            audit(c,u,sid,"Order",id,action,reason)
            labels={"confirm":"was confirmed","prepare":"is ready","dispatch":"is out for delivery","handover":"was completed","payment":"payment updated","return":"return recorded","cancel":"was cancelled"}
            notify(c,o["farmer_id"],f"Order ORD-{id:04d} {labels[action]} ({target}).")
            if action=="cancel" and u["role"]=="farmer": notify_store(c,sid,f"ORD-{id:04d} was cancelled by the farmer.")
            event(c,u,id,target if target!=status else action.capitalize(),reason)
            return order(c,id,u)
        return once(c,u,f"order:{id}:{action}",key,p,run)
@app.get("/api/v1/notifications")
def notifications(u=Depends(auth)):
    with authorized_db(u) as c: return rows(c,"SELECT * FROM notifications WHERE user_id=? ORDER BY id DESC",(u["id"],))
@app.post("/api/v1/notifications/read")
def mark_read(u=Depends(auth)):
    with authorized_db(u,True) as c: c.execute("UPDATE notifications SET read=1 WHERE user_id=?",(u["id"],))
    return {"ok":True}
@app.get("/api/v1/audit")
def audits(u=Depends(auth)):
    require(u,"manager","admin")
    with authorized_db(u) as c: return rows(c,"SELECT * FROM audit WHERE store_id=? ORDER BY id DESC LIMIT 300",(store(u),)) if u["role"]=="manager" else rows(c,"SELECT * FROM audit ORDER BY id DESC LIMIT 300")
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
    with authorized_db(u,True) as c:
        cur=one(c,"SELECT * FROM stores WHERE id=?",(integer(id,"Store ID",1),))
        active=p.get("active",cur["active"])
        if type(active)!=int or active not in (0,1): fail(422,"Invalid store status")
        c.execute("UPDATE stores SET active=?,name=?,location=?,contact=?,hours=? WHERE id=?",(active,string(p.get("name",cur["name"]),"Name"),string(p.get("location",cur["location"]),"Location"),optional_text(p.get("contact",cur["contact"]),"Contact"),optional_text(p.get("hours",cur["hours"]),"Hours"),id))
        if not active: c.execute("DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE store_id=?)",(id,))
        audit(c,u,id,"Store",id,"Enabled" if active else "Disabled")
        return {"id":id,"active":active}

@app.post("/api/v1/admin/stores")
def add_store(p:dict,u=Depends(auth)):
    require(u,"admin")
    with authorized_db(u,True) as c:
        id=insert_id(c, "INSERT INTO stores(name,location,contact,hours) VALUES(?,?,?,?)",(string(p.get("name"),"Name"),string(p.get("location"),"Location"),optional_text(p.get("contact",""),"Contact"),optional_text(p.get("hours",""),"Hours")))
        audit(c,u,id,"Store",id,"Created"); return {"id":id}
@app.patch("/api/v1/me")
def update_profile(p:dict,u=Depends(auth)):
    with authorized_db(u,True) as c:
        cur=one(c,"SELECT name,phone,address FROM users WHERE id=?",(u["id"],))
        c.execute("UPDATE users SET name=?,phone=?,address=? WHERE id=?",(string(p.get("name",cur["name"]),"Name"),optional_text(p.get("phone",cur["phone"]),"Phone"),optional_text(p.get("address",cur["address"]),"Address"),u["id"]))
        audit(c,u,u["store_id"],"User",u["id"],"Profile updated")
        return {"ok":True}
@app.get("/api/v1/store")
def store_profile(u=Depends(auth)):
    sid=store(u)
    with authorized_db(u) as c: return one(c,"SELECT * FROM stores WHERE id=?",(sid,))
@app.patch("/api/v1/store")
def store_update(p:dict,u=Depends(auth)):
    require(u,"manager"); sid=store(u)
    with authorized_db(u,True) as c:
        s=one(c,"SELECT * FROM stores WHERE id=?",(sid,))
        c.execute("UPDATE stores SET name=?,location=?,contact=?,hours=? WHERE id=?",(string(p.get("name",s["name"]),"Name"),string(p.get("location",s["location"]),"Location"),optional_text(p.get("contact",s["contact"]),"Contact"),optional_text(p.get("hours",s["hours"]),"Hours"),sid))
        audit(c,u,sid,"Store",sid,"Profile updated"); return one(c,"SELECT * FROM stores WHERE id=?",(sid,))
@app.get("/api/v1/deliveries")
def deliveries(u=Depends(auth)):
    sid=store(u)
    with authorized_db(u) as c:
        ids=rows(c,"SELECT id FROM orders WHERE store_id=? AND fulfillment='Delivery' AND status<>'Cancelled' ORDER BY CASE status WHEN 'Dispatched' THEN 0 WHEN 'Ready' THEN 1 WHEN 'Confirmed' THEN 2 WHEN 'Submitted' THEN 3 ELSE 4 END, id DESC LIMIT 100",(sid,))
        return [order(c,x["id"],u) for x in ids]

# Charts group by the calendar day in the Philippines, where the stores are, not by UTC.
MANILA=datetime.timezone(datetime.timedelta(hours=8))
def local_day(ts):
    t=datetime.datetime.fromisoformat(str(ts).replace("Z","+00:00"))
    if t.tzinfo is None: t=t.replace(tzinfo=datetime.timezone.utc)
    return t.astimezone(MANILA).date()
def manila_today(): return datetime.datetime.now(MANILA).date()
def daily_series(c,where,args,days=14):
    today=manila_today(); start=today-datetime.timedelta(days=days-1)
    data=rows(c,f"SELECT o.id,o.completed_at,SUM((ol.qty-ol.returned)*ol.price) AS sales FROM orders o JOIN order_lines ol ON ol.order_id=o.id WHERE o.status='Completed' AND {where} AND substr(o.completed_at,1,10)>=? GROUP BY o.id,o.completed_at",args+(str(start-datetime.timedelta(days=1)),))
    by={}
    for r in data:
        d=local_day(r["completed_at"])
        if d<start or d>today: continue
        b=by.setdefault(d,{"sales":0,"orders":0}); b["sales"]+=int(r["sales"] or 0); b["orders"]+=1
    return [{"date":str(d),"sales":by.get(d,{}).get("sales",0),"orders":by.get(d,{}).get("orders",0)} for d in (start+datetime.timedelta(days=i) for i in range(days))]

@app.get("/api/v1/dashboard")
def dashboard(u=Depends(auth)):
    with authorized_db(u) as c:
        if u["role"]=="farmer":
            mine=rows(c,"SELECT status,COUNT(*) AS n,SUM(total) AS t FROM orders WHERE farmer_id=? GROUP BY status",(u["id"],))
            count=lambda *st:sum(r["n"] for r in mine if r["status"] in st)
            recent=[order(c,x["id"],u) for x in rows(c,"SELECT id FROM orders WHERE farmer_id=? ORDER BY id DESC LIMIT 5",(u["id"],))]
            return {"role":"farmer","active":count("Submitted","Confirmed","Ready","Dispatched"),"in_transit":count("Dispatched"),"completed":count("Completed"),
                "spent":int(sum(r["t"] or 0 for r in mine if r["status"]=="Completed")),"recent":recent,
                "stores":c.execute("SELECT COUNT(*) AS n FROM stores WHERE active=1").fetchone()["n"],
                "featured":rows(c,"SELECT l.id,l.name,l.category,l.unit,l.price,l.on_hand-l.reserved AS available,s.name AS store_name FROM listings l JOIN stores s ON s.id=l.store_id WHERE l.active=1 AND s.active=1 AND l.on_hand-l.reserved>0 ORDER BY l.id DESC LIMIT 4")}
        if u["role"]=="admin":
            return {"role":"admin","stores":rows(c,"SELECT s.id,s.name,s.location,s.active,(SELECT COUNT(*) FROM listings l WHERE l.store_id=s.id) AS products,(SELECT COUNT(*) FROM orders o WHERE o.store_id=s.id) AS orders,(SELECT COALESCE(SUM(o.total),0) FROM orders o WHERE o.store_id=s.id AND o.status='Completed') AS sales FROM stores s ORDER BY s.name"),
                "users":rows(c,"SELECT role,COUNT(*) AS n FROM users WHERE active=1 GROUP BY role"),
                "orders":rows(c,"SELECT status,COUNT(*) AS n FROM orders GROUP BY status"),
                "trend":daily_series(c,"1=1",()),"recent_audit":rows(c,"SELECT * FROM audit ORDER BY id DESC LIMIT 8")}
        sid=store(u)
        ostat=rows(c,"SELECT status,COUNT(*) AS n FROM orders WHERE store_id=? GROUP BY status",(sid,))
        n=lambda st:sum(r["n"] for r in ostat if r["status"]==st)
        low=rows(c,"SELECT id,name,sku,unit,on_hand-reserved AS available,threshold,supplier_id FROM listings WHERE store_id=? AND active=1 AND on_hand-reserved<=threshold ORDER BY on_hand-reserved LIMIT 8",(sid,))
        top=rows(c,"SELECT ol.name,SUM(ol.qty-ol.returned) AS units,SUM((ol.qty-ol.returned)*ol.price) AS sales FROM order_lines ol JOIN orders o ON o.id=ol.order_id WHERE o.store_id=? AND o.status='Completed' GROUP BY ol.name ORDER BY sales DESC LIMIT 5",(sid,))
        for t in top: t["units"]=int(t["units"]); t["sales"]=int(t["sales"])
        trend=daily_series(c,"o.store_id=?",(sid,))
        pos_open=rows(c,"SELECT p.id,p.status,p.eta,s.name AS supplier,p.qty,p.received FROM pos p JOIN suppliers s ON s.id=p.supplier_id WHERE p.store_id=? AND p.status IN ('Draft','Approved','Partial') ORDER BY p.eta LIMIT 6",(sid,))
        recent=[order(c,x["id"],u) for x in rows(c,"SELECT id FROM orders WHERE store_id=? ORDER BY id DESC LIMIT 6",(sid,))]
        value=c.execute("SELECT COALESCE(SUM(on_hand*price),0) AS v,COUNT(*) AS n FROM listings WHERE store_id=? AND active=1",(sid,)).fetchone()
        result={"role":u["role"],"orders":{r["status"]:r["n"] for r in ostat},"new_orders":n("Submitted"),"to_prepare":n("Confirmed"),"ready":n("Ready"),"in_transit":n("Dispatched"),
            "low_stock":low,"open_pos":pos_open,"recent":recent,"trend":trend,"top":top,"listings":value["n"],
            "sales_14d":sum(x["sales"] for x in trend),"stock_value":int(value["v"])}
        if u["role"]=="staff": result.pop("stock_value"); result.pop("sales_14d")
        return result
def report(c,u,start,end,category):
    require(u,"manager","admin")
    try:
        if parse_date(start)>parse_date(end): fail(422,"Invalid report date range")
    except ValueError: fail(422,"Invalid report date")
    sid=u["store_id"] if u["role"]=="manager" else None
    w="(CAST(? AS BIGINT) IS NULL OR l.store_id=?) AND (?='' OR l.category=?)"; args=(sid,sid,category,category)
    inv=rows(c,f"SELECT l.id,l.name,l.sku,l.category,l.price,l.on_hand,l.reserved,l.on_hand-l.reserved AS available,l.threshold,l.unit FROM listings l WHERE {w} AND l.active=1",args)
    sales=rows(c,f"""SELECT substr(o.completed_at,1,10) AS date, SUM((ol.qty-ol.returned)*ol.price) AS sales, SUM(ol.qty-ol.returned) AS units FROM orders o JOIN order_lines ol ON ol.order_id=o.id JOIN listings l ON l.id=ol.listing_id WHERE o.status='Completed' AND {w} AND substr(o.completed_at,1,10)>=? AND substr(o.completed_at,1,10)<=? GROUP BY date ORDER BY date""",args+(start,end))
    os=rows(c,"SELECT status,COUNT(*) AS count FROM orders WHERE (CAST(? AS BIGINT) IS NULL OR store_id=?) AND substr(created,1,10)>=? AND substr(created,1,10)<=? AND (?='' OR EXISTS(SELECT 1 FROM order_lines ol JOIN listings l ON l.id=ol.listing_id WHERE ol.order_id=orders.id AND l.category=?)) GROUP BY status",(sid,sid,start,end,category,category))
    procurement=rows(c,f"SELECT p.status,COUNT(DISTINCT p.id) AS count,SUM(pl.qty) AS ordered,SUM(pl.received) AS received,SUM(pl.qty*pl.cost) AS value FROM pos p JOIN po_lines pl ON pl.po_id=p.id JOIN listings l ON l.id=pl.listing_id WHERE {w} AND substr(p.created,1,10)>=? AND substr(p.created,1,10)<=? GROUP BY p.status",args+(start,end))
    by_category=rows(c,f"""SELECT l.category,SUM((ol.qty-ol.returned)*ol.price) AS sales,SUM(ol.qty-ol.returned) AS units FROM orders o JOIN order_lines ol ON ol.order_id=o.id JOIN listings l ON l.id=ol.listing_id WHERE o.status='Completed' AND {w} AND substr(o.completed_at,1,10)>=? AND substr(o.completed_at,1,10)<=? GROUP BY l.category ORDER BY sales DESC""",args+(start,end))
    top=rows(c,f"""SELECT ol.name,l.category,SUM((ol.qty-ol.returned)*ol.price) AS sales,SUM(ol.qty-ol.returned) AS units FROM orders o JOIN order_lines ol ON ol.order_id=o.id JOIN listings l ON l.id=ol.listing_id WHERE o.status='Completed' AND {w} AND substr(o.completed_at,1,10)>=? AND substr(o.completed_at,1,10)<=? GROUP BY ol.name,l.category ORDER BY sales DESC LIMIT 10""",args+(start,end))
    for record in by_category+top: record["sales"]=int(record["sales"] or 0); record["units"]=int(record["units"] or 0)
    categories=[r["category"] for r in rows(c,"SELECT DISTINCT l.category FROM listings l WHERE (CAST(? AS BIGINT) IS NULL OR l.store_id=?) ORDER BY l.category",(sid,sid))]
    for record in sales:
        record["sales"]=int(record["sales"]); record["units"]=int(record["units"])
    for record in procurement:
        record["ordered"]=int(record["ordered"]); record["received"]=int(record["received"]); record["value"]=int(record["value"] or 0)
    monthly=monthly_series(c,sid)
    return {"monthly":monthly,"sales":sum(r["sales"] for r in sales),"trend":sales,"inventory":inv,"orders":os,"procurement":procurement,"low_stock":sum(r["available"]<=r["threshold"] for r in inv),"refreshed_at":now(),"start":start,"end":end,"category":category,"by_category":by_category,"top_products":top,"categories":categories,"stock_value":sum(r["on_hand"]*r["price"] for r in inv)}
@app.get("/api/v1/reports")
def reports(start:str="2000-01-01",end:str="2099-12-31",category:str="",u=Depends(auth)):
    with authorized_db(u) as c: return report(c,u,start,end,category)
@app.get("/api/v1/reports/export")
def export(start:str="2000-01-01",end:str="2099-12-31",category:str="",u=Depends(auth)):
    with authorized_db(u) as c: r=report(c,u,start,end,category)
    stream=io.StringIO(); writer=csv.writer(stream); writer.writerow(["Date","Net sales PHP","Units"])
    for x in r["trend"]:writer.writerow([x["date"],f'{x["sales"]/100:.2f}',x["units"]])
    return StreamingResponse(iter([stream.getvalue()]),media_type="text/csv",headers={"Content-Disposition":"attachment; filename=agrigrow-sales.csv"})

def month_starts(n=6):
    today=manila_today(); y,m=today.year,today.month; out=[]
    for _ in range(n):
        out.append(datetime.date(y,m,1)); m-=1
        if m==0: y,m=y-1,12
    return list(reversed(out))
def monthly_series(c,sid):
    """Sales (completed orders) and procurement (accepted receipts at PO cost) per month, last 6 months."""
    months=month_starts(); first=str(months[0]-datetime.timedelta(days=1))
    sales=rows(c,"SELECT o.completed_at AS t,SUM((ol.qty-ol.returned)*ol.price) AS v FROM orders o JOIN order_lines ol ON ol.order_id=o.id WHERE o.status='Completed' AND (CAST(? AS BIGINT) IS NULL OR o.store_id=?) AND substr(o.completed_at,1,10)>=? GROUP BY o.id,o.completed_at",(sid,sid,first))
    proc=rows(c,"SELECT r.created AS t,SUM(r.accepted*pl.cost) AS v FROM receipts r JOIN po_lines pl ON pl.id=r.line_id JOIN pos p ON p.id=r.po_id WHERE (CAST(? AS BIGINT) IS NULL OR p.store_id=?) AND substr(r.created,1,10)>=? GROUP BY r.id,r.created",(sid,sid,first))
    def bucket(data):
        out={}
        for r in data:
            k=str(local_day(r["t"]))[:7]; out[k]=out.get(k,0)+int(r["v"] or 0)
        return out
    s=bucket(sales); pr=bucket(proc)
    return [{"month":str(m)[:7],"label":m.strftime("%b"),"sub":m.strftime("%B %Y"),"sales":s.get(str(m)[:7],0),"procurement":pr.get(str(m)[:7],0)} for m in months]

@app.get("/api/v1/movements")
def store_movements(limit:int=50,u=Depends(auth)):
    sid=store(u)
    with authorized_db(u) as c:
        today=datetime.date.today().isoformat()
        items=rows(c,"SELECT m.*,l.name AS product,l.sku,l.unit FROM movements m JOIN listings l ON l.id=m.listing_id WHERE l.store_id=? ORDER BY m.id DESC LIMIT ?",(sid,max(1,min(limit,300))))
        count=c.execute("SELECT COUNT(*) AS n FROM movements m JOIN listings l ON l.id=m.listing_id WHERE l.store_id=? AND substr(m.created,1,10)=?",(sid,today)).fetchone()["n"]
        return {"items":items,"today":count}

def forecast_rows(c,sid):
    """Demand forecast per product from the last 90 days of completed sales.

    avg_monthly is the 90-day average per 30 days. The next-month forecast weights the
    latest 30 days at 50% and the 90-day average at 50%, so a rising season shows up.
    suggested = forecast + reorder level - available - quantity already on open POs."""
    today=datetime.date.today()
    d30=str(today-datetime.timedelta(days=30)); d90=str(today-datetime.timedelta(days=90))
    sold=rows(c,"SELECT ol.listing_id,SUM(CASE WHEN substr(o.completed_at,1,10)>=? THEN ol.qty-ol.returned ELSE 0 END) AS last30,SUM(ol.qty-ol.returned) AS last90 FROM orders o JOIN order_lines ol ON ol.order_id=o.id WHERE o.status='Completed' AND o.store_id=? AND substr(o.completed_at,1,10)>=? GROUP BY ol.listing_id",(d30,sid,d90))
    by={r["listing_id"]:r for r in sold}
    incoming={r["listing_id"]:int(r["n"] or 0) for r in rows(c,"SELECT pl.listing_id,SUM(pl.qty-pl.received) AS n FROM po_lines pl JOIN pos p ON p.id=pl.po_id WHERE p.store_id=? AND p.status IN ('Draft','Approved','Partial') GROUP BY pl.listing_id",(sid,))}
    out=[]
    for l in rows(c,"SELECT l.id,l.name,l.sku,l.category,l.unit,l.price,l.threshold,l.on_hand-l.reserved AS available,l.supplier_id,s.name AS supplier FROM listings l LEFT JOIN suppliers s ON s.id=l.supplier_id WHERE l.store_id=? AND l.active=1 ORDER BY l.name",(sid,)):
        r=by.get(l["id"],{}); last30=int(r.get("last30") or 0); last90=int(r.get("last90") or 0)
        avg=round(last90/3); fc=round(0.5*last30+0.5*avg)
        inc=incoming.get(l["id"],0)
        suggested=max(0,fc+l["threshold"]-l["available"]-inc)
        if fc==0 and l["available"]>0: level="Low"
        elif l["available"]+inc<fc: level="High"
        elif l["available"]>3*max(fc,1) and l["available"]>l["threshold"]*2: level="Overstock risk"
        elif l["available"]+inc<fc+l["threshold"]: level="Medium"
        else: level="Low"
        out.append({**l,"last30":last30,"avg_monthly":avg,"forecast":fc,"incoming":inc,"suggested":suggested,"demand":level})
    order={"High":0,"Medium":1,"Low":2,"Overstock risk":3}
    out.sort(key=lambda x:(order[x["demand"]],-x["forecast"]))
    return out

@app.get("/api/v1/forecast")
def forecast(u=Depends(auth)):
    sid=store(u)
    with authorized_db(u) as c:
        items=forecast_rows(c,sid)
        cats={}
        for x in items:
            k=cats.setdefault(x["category"],{"category":x["category"],"forecast":0,"last30":0,"avg":0})
            k["forecast"]+=x["forecast"]; k["last30"]+=x["last30"]; k["avg"]+=x["avg_monthly"]
        for k in cats.values():
            k["trend"]="Rising" if k["last30"]>k["avg"]*1.15 else "Falling" if k["last30"]<k["avg"]*0.85 else "Steady"
        return {"items":items,"categories":sorted(cats.values(),key=lambda k:-k["forecast"]),
            "stats":{"analyzed":len(items),"high":sum(x["demand"]=="High" for x in items),"suggested":sum(x["suggested"]>0 for x in items),"overstock":sum(x["demand"]=="Overstock risk" for x in items)},
            "method":"Next month = 50% last 30 days + 50% average month over the last 90 days of completed sales."}
