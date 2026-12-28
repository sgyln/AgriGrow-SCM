import datetime
import os
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from fastapi.testclient import TestClient
os.environ["AGRIGROW_DB_BACKEND"]="sqlite"
import app

class Workflows(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp=tempfile.TemporaryDirectory()
        app.DB=Path(cls.temp.name)/"test.db"
        cls.client=TestClient(app.app)
        cls.client.__enter__()
        cls.auth={}
        for role in ("manager","manager2","farmer","staff","admin"):
            response=cls.client.post("/api/v1/auth/sign-in",json={"email":role+"@demo.test","password":"AgriDemo!2026"})
            assert response.status_code==200,response.text
            cls.auth[role]={"Authorization":"Bearer "+response.json()["token"]}
    @classmethod
    def tearDownClass(cls):
        cls.client.__exit__(None,None,None)
        cls.temp.cleanup()
    def get(self,path,role):
        return self.client.get("/api/v1"+path,headers=self.auth[role])
    def post(self,path,role,body,key="test"):
        return self.client.post("/api/v1"+path,json=body,headers={**self.auth[role],"Idempotency-Key":key})
    def stock(self,id=1):
        return next(x for x in self.get("/inventory","manager").json() if x["id"]==id)
    def test_auth_and_tenants(self):
        self.assertEqual(self.client.get("/api/v1/inventory").status_code,401)
        self.assertEqual(self.get("/inventory","farmer").status_code,403)
        self.assertEqual(self.get("/reports","staff").status_code,403)
        self.assertEqual(self.get("/inventory/1/movements","manager2").status_code,404)
        self.assertEqual(self.get("/admin/users","manager").status_code,403)
        self.assertTrue(all(x["store_id"]==2 for x in self.get("/inventory","manager2").json()))
        self.assertTrue(all("cost" not in x for x in self.get("/purchase-orders","staff").json()))
    def test_selected_order_detail_scope_and_no_mutation(self):
        uid=self.get("/me","farmer").json()["id"]
        fixture="Selected order detail QA"
        own=[]; foreign=None
        with app.db(True) as c:
            other=app.insert_id(c,"INSERT INTO users(name,email,hash,role) VALUES(?,?,?,'farmer')",
                                ("Synthetic detail farmer","detail-foreign@test.invalid","invalid"))
            for owner,sid in ((uid,1),(uid,2),(other,1)):
                stamp="2026-12-26T16:00:00+00:00"
                oid=app.insert_id(c,"""INSERT INTO orders(store_id,farmer_id,status,fulfillment,payment_method,
                    payment_status,contact,address,total,created,updated,notes) VALUES(?,?,'Submitted','Pickup',
                    'Cash','Unpaid',?,'',579,?,?,?)""",(sid,owner,"Synthetic detail contact",stamp,stamp,fixture))
                c.execute("""INSERT INTO order_lines(order_id,listing_id,name,sku,unit,qty,price)
                    VALUES(?,?,?,?,?,3,193)""",(oid,1 if sid==1 else 7,"Snapshot detail item","DETAIL-SNAPSHOT","bag"))
                if owner==uid: own.append(oid)
                else: foreign=oid
        try:
            with app.db() as c:
                baseline={t:app.rows(c,f"SELECT * FROM {t} ORDER BY id") for t in ("orders","order_lines","audit")}
                idempotency=app.rows(c,"SELECT * FROM idempotency ORDER BY user_id,operation,key")
            snapshots={r:{o["id"]:o for o in self.get("/orders",r).json()}
                       for r in ("farmer","manager","staff","manager2")}
            for role,oid in (("farmer",own[0]),("farmer",own[1]),("manager",own[0]),
                             ("staff",own[0]),("manager",foreign),("manager2",own[1])):
                response=self.get(f"/orders/{oid}",role)
                self.assertEqual(response.status_code,200,response.text)
                self.assertEqual(response.headers.get("cache-control"),"no-store")
                self.assertEqual(response.json(),snapshots[role][oid])
                self.assertEqual([l["sku"] for l in response.json()["lines"]],["DETAIL-SNAPSHOT"])
            for role,oid in (("farmer",foreign),("manager",own[1]),("staff",own[1]),
                             ("manager2",own[0]),("manager2",foreign)):
                response=self.get(f"/orders/{oid}",role)
                missing=self.get("/orders/2147483647",role)
                self.assertEqual(response.status_code,404)
                self.assertEqual(missing.status_code,404)
                self.assertEqual(response.json(),missing.json())
                self.assertEqual(response.headers.get("cache-control"),"no-store")
            self.assertEqual(self.get(f"/orders/{own[0]}","admin").status_code,403)
            self.assertEqual(self.client.get(f"/api/v1/orders/{own[0]}").status_code,401)
            self.assertEqual(self.client.get(f"/api/v1/orders/{own[0]}",
                headers={"Authorization":"Bearer invalid"}).status_code,401)
            for ref in ("0","-1","01","1.0","1e0","not-a-number","2147483648","9999999999999999999999"):
                self.assertEqual(self.get(f"/orders/{ref}","farmer").status_code,422,ref)
            for q in ("?farmer_id=2","?store_id=1","?id=1&id=2","?extra="):
                self.assertEqual(self.get(f"/orders/{own[0]}{q}","farmer").status_code,422,q)
            # Static history is not captured by the selected-order route.
            self.assertEqual(self.get("/orders/history","farmer").status_code,200)
            with app.db() as c:
                for t,data in baseline.items():
                    self.assertEqual(app.rows(c,f"SELECT * FROM {t} ORDER BY id"),data)
                self.assertEqual(app.rows(c,"SELECT * FROM idempotency ORDER BY user_id,operation,key"),idempotency)
        finally:
            with app.db(True) as c:
                c.execute("DELETE FROM order_lines WHERE order_id IN (SELECT id FROM orders WHERE notes=?)",(fixture,))
                c.execute("DELETE FROM orders WHERE notes=?",(fixture,))
                c.execute("DELETE FROM users WHERE id=?",(other,))
    def test_farmer_order_history_bounded_and_filtered(self):
        path="/api/v1/orders/history"
        statuses=("Submitted","Confirmed","Ready","Completed","Cancelled")
        self.assertEqual(self.client.get(path).status_code,401)
        for role in ("manager","manager2","staff","admin"):
            self.assertEqual(self.client.get(path,headers=self.auth[role]).status_code,403)
        headers=self.auth["farmer"]
        uid=self.client.get("/api/v1/me",headers=headers).json()["id"]
        fixture="History pagination QA"
        added=[]
        with app.db(True) as c:
            foreign=app.insert_id(c,"INSERT INTO users(name,email,hash,role) VALUES(?,?,?,'farmer')",
                                  ("Synthetic","history-foreign@test.invalid","invalid"))
            for i in range(125):
                owner=uid if i<123 else foreign
                sid=1 if i%2 else 2
                status=statuses[i%5]
                created="2026-12-26T15:59:59+00:00" if i%2 else "2026-12-26T16:00:00+00:00"
                fulfillment="Delivery" if i%2 else "Pickup"
                pay="Paid" if i%3 else "Unpaid"
                oid=app.insert_id(c,"""INSERT INTO orders(store_id,farmer_id,status,fulfillment,payment_method,
                    payment_status,contact,address,total,created,updated,completed_at,notes)
                    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)""",(sid,owner,status,fulfillment,"Cash",pay,"Private history contact",
                    "Synthetic delivery" if fulfillment=="Delivery" else "",123,created,created,
                    created if status=="Completed" else None,fixture))
                added.append(oid)
                c.execute("""INSERT INTO order_lines(order_id,listing_id,name,sku,unit,qty,price)
                    VALUES(?,?,?,?,?,1,123)""",(oid,1 if sid==1 else 7,"History garden %_!","HIST-"+str(i),"bag"))
        try:
            legacy=self.get("/orders","farmer").json()
            counts={s:sum(o["status"]==s for o in legacy) for s in statuses}
            counts["All"]=len(legacy)
            defaults={"status":"All","search":"","start":"","end":"","fulfillment":"","payment":""}
            def page(params=None):
                r=self.client.get(path,headers=headers,params=params or {})
                self.assertEqual(r.status_code,200,r.text)
                self.assertEqual(r.headers.get("cache-control"),"no-store")
                return r.json()
            for number in range(1,(len(legacy)+9)//10+1):
                self.assertEqual(page({"page":number}),{"farmer_id":uid,"total":len(legacy),"counts":counts,
                    "count":len(legacy),"page":number,"page_size":10,"filters":defaults,
                    "items":legacy[(number-1)*10:number*10]})
            last=max(1,(len(legacy)+9)//10)
            self.assertEqual(page({"page":9007199254740991})["page"],last)
            for filters,expected in (
                ({"search":"  HiSTory Garden %_!  "},[o for o in legacy if o["id"] in added]),
                ({"search":"HIST-123"},[]),
                ({"search":"Private history contact"},[]),
                ({"search":"ORD-"+str(added[41]).zfill(4)},[o for o in legacy if o["id"]==added[41]]),
                ({"search":"%_"},[o for o in legacy if o["id"] in added]),
                ({"search":"History garden %_!","start":"2026-12-27","end":"2026-12-27","fulfillment":"Pickup",
                  "payment":"Unpaid","status":"Ready"},[o for o in legacy if o["id"] in added and
                    o["created"]=="2026-12-26T16:00:00+00:00" and o["fulfillment"]=="Pickup"
                    and o["payment_status"]=="Unpaid" and o["status"]=="Ready"]),
                ({"search":"History garden","start":"2026-12-26","end":"2026-12-26"},[o for o in legacy if o["id"] in added and
                    o["created"]=="2026-12-26T15:59:59+00:00"]),
            ):
                actual=page(filters)
                echo={**defaults,**filters};echo["search"]=echo["search"].strip()
                self.assertEqual(actual,{"farmer_id":uid,"total":len(legacy),"counts":counts,
                    "count":len(expected),"page":1,"page_size":10,"filters":echo,"items":expected[:10]})
            for q in ("?farmer_id=1","?store_id=1","?page=0","?page=01","?page=9007199254740992",
                      "?page=1&page=2","?status=all","?status=Ready&status=All","?search=%00",
                      "?start=2026-02-30","?start=2026-12-27&end=2026-12-26","?fulfillment=Dispatch",
                      "?payment=Refunded","?page_size=100"):
                self.assertEqual(self.client.get(path+q,headers=headers).status_code,422,q)
            self.assertEqual(self.client.get(path,headers=headers,params={"search":"x"*201}).status_code,422)
            # The list projection never mutates any existing order or line.
            self.assertEqual(self.get("/orders","farmer").json(),legacy)
        finally:
            with app.db(True) as c:
                c.execute("DELETE FROM order_lines WHERE order_id IN (SELECT id FROM orders WHERE notes=?)",(fixture,))
                c.execute("DELETE FROM orders WHERE notes=?",(fixture,))
                c.execute("DELETE FROM users WHERE id=?",(foreign,))
    def test_store_order_queue_bounded_priority_scope_and_delivery(self):
        path="/api/v1/orders/queue"
        statuses=("Submitted","Confirmed","Ready","Completed","Cancelled")
        defaults={"status":"All","search":"","start":"","end":"","fulfillment":"","payment":""}
        pht=datetime.timezone(datetime.timedelta(hours=8))
        today=datetime.datetime.now(pht).date()
        midnight=datetime.datetime.combine(today,datetime.time(),tzinfo=pht).astimezone(datetime.timezone.utc)
        prior=(midnight-datetime.timedelta(seconds=1)).isoformat()
        current=midnight.isoformat()
        self.assertEqual(self.client.get(path).status_code,401)
        self.assertEqual(self.client.get(path,headers={"Authorization":"Bearer unknown"}).status_code,401)
        for role in ("farmer","admin"):
            self.assertEqual(self.client.get(path,headers=self.auth[role]).status_code,403)
        uid=self.get("/me","farmer").json()["id"]
        fixture="Store queue pagination QA"
        added={1:[],2:[]}
        with app.db(True) as c:
            second=app.insert_id(c,"INSERT INTO users(name,email,hash,role) VALUES(?,?,?,'farmer')",
                                 ("Synthetic queue farmer","queue-foreign@test.invalid","invalid"))
            for i in range(85):
                sid=1 if i<65 else 2
                status=statuses[i%5]
                fulfillment="Delivery" if i%2 else "Pickup"
                payment="Paid" if i%3 else "Unpaid"
                created=prior if i%3 else current
                completed=current if i%4 else prior
                # Completed rows' handover never precedes their creation.
                if status=="Completed" and completed<created:
                    created=completed
                oid=app.insert_id(c,"""INSERT INTO orders(store_id,farmer_id,status,fulfillment,payment_method,
                    payment_status,contact,address,total,created,updated,completed_at,notes)
                    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                    (sid,uid if i%3 else second,status,fulfillment,"Cash",payment,"Queue private %_! contact",
                     "Queue address should never match" if fulfillment=="Delivery" else "",579,
                     created,completed if status=="Completed" else created,completed if status=="Completed" else None,fixture))
                added[sid].append(oid)
                c.execute("""INSERT INTO order_lines(order_id,listing_id,name,sku,unit,qty,price)
                    VALUES(?,?,?,?,?,3,193)""",
                    (oid,1 if sid==1 else 7,"Queue snapshot product","QUEUE-"+str(i),"bag"))
        try:
            with app.db() as c:
                baseline={t:app.rows(c,f"SELECT * FROM {t} ORDER BY id") for t in
                          ("orders","order_lines","listings","audit","movements","notifications")}
                idempotency=app.rows(c,"SELECT * FROM idempotency ORDER BY user_id,operation,key")

            def local_day(value):
                return datetime.datetime.fromisoformat(value).astimezone(pht).date().isoformat()

            for role,sid in (("manager",1),("staff",1),("manager2",2)):
                headers=self.auth[role]
                legacy=self.get("/orders",role).json()
                self.assertTrue(all(o["store_id"]==sid for o in legacy))
                ordered=sorted(legacy,key=lambda o:(statuses.index(o["status"]),-o["id"]))
                counts={s:sum(o["status"]==s for o in ordered) for s in statuses}
                counts["All"]=len(ordered)
                def expected(filters):
                    needle=filters.get("search","").strip().lower()
                    def matches(o):
                        fields=[f"ORD-{o['id']:04d}",str(o["id"]),str(o["store_id"]),str(o["farmer_id"]),
                                o["contact"] or "",*(v for l in o["lines"] for v in (l["name"],l["sku"]))]
                        day=local_day(o["created"])
                        return (not needle or any(needle in f.lower() for f in fields)) and (
                            not filters.get("status") or filters["status"]=="All" or o["status"]==filters["status"]) and (
                            not filters.get("fulfillment") or o["fulfillment"]==filters["fulfillment"]) and (
                            not filters.get("payment") or o["payment_status"]==filters["payment"]) and (
                            not filters.get("start") or day>=filters["start"]) and (
                            not filters.get("end") or day<=filters["end"])
                    return [o for o in ordered if matches(o)]

                def assert_page(filters=None,requested=1):
                    filters=filters or {}
                    before=datetime.datetime.now(pht).date().isoformat()
                    response=self.client.get(path,headers=headers,params={**filters,"page":requested})
                    after=datetime.datetime.now(pht).date().isoformat()
                    self.assertEqual(response.status_code,200,response.text)
                    self.assertEqual(response.headers.get("cache-control"),"no-store")
                    actual=response.json()
                    day=actual["delivery"]["day"]
                    self.assertIn(day,(before,after))
                    matches=expected(filters)
                    page=min(requested,max(1,(len(matches)+9)//10))
                    echo={**defaults,**filters}
                    echo["search"]=echo["search"].strip()
                    delivery={"day":day,
                              "ready":sum(o["fulfillment"]=="Delivery" and o["status"]=="Ready" for o in ordered),
                              "completed_today":sum(o["fulfillment"]=="Delivery" and o["status"]=="Completed"
                                                 and local_day(o["completed_at"])==day for o in ordered)}
                    self.assertEqual(actual,{"store_id":sid,"total":len(ordered),"counts":counts,
                        "count":len(matches),"page":page,"page_size":10,"filters":echo,
                        "items":matches[(page-1)*10:page*10],"delivery":delivery})
                    return actual

                seen=[]
                for number in range(1,max(1,(len(ordered)+9)//10)+1):
                    seen.extend(assert_page(requested=number)["items"])
                self.assertEqual(seen,ordered)
                self.assertEqual(len({o["id"] for o in seen}),len(ordered))
                self.assertEqual(assert_page(requested=9007199254740991)["page"],max(1,(len(ordered)+9)//10))
                for filters in (
                    {"search":"  QUEUE SNAPSHOT  "},{"search":"queue private %_! CONTACT"},
                    {"search":"%_!"},{"search":"QUEUE ADDRESS SHOULD NEVER MATCH"},
                    {"search":f"ORD-{added[sid][4]:04d}"},{"search":f"ORD-{added[3-sid][4]:04d}"},
                    {"search":str(second)},{"search":str(sid)},{"search":f"QUEUE-{0 if sid==1 else 70}"},
                    {"status":"Ready","fulfillment":"Delivery","payment":"Unpaid","search":"queue snapshot"},
                    {"start":today.isoformat(),"end":today.isoformat(),"search":"Queue snapshot"},
                    {"start":(today-datetime.timedelta(days=1)).isoformat(),"end":(today-datetime.timedelta(days=1)).isoformat(),
                     "search":"Queue snapshot","status":"Completed","fulfillment":"Delivery"},
                    {"search":"no orders match this query"},
                ):
                    actual=assert_page(filters)
                    if filters.get("search") in ("QUEUE ADDRESS SHOULD NEVER MATCH",f"ORD-{added[3-sid][4]:04d}","no orders match this query"):
                        self.assertEqual(actual["count"],0)
                for query in ("?store_id=2","?farmer_id=2","?page_size=100","?page=0","?page=01",
                              "?page=9007199254740992","?page=1&page=2","?status=all","?status=Ready&status=All",
                              "?search=%00","?start=2026-02-30","?start=2026-12-27&end=2026-12-26",
                              "?fulfillment=Dispatch","?payment=Refunded","?delivery=1"):
                    self.assertEqual(self.client.get(path+query,headers=headers).status_code,422,query)
                self.assertEqual(self.client.get(path,headers=headers,params={"search":"x"*201}).status_code,422)
            # Legacy list and detail remain independently available with the
            # same authorized record, and the static queue route wins over
            # the selected-order path without widening either scope.
            self.assertEqual(self.get("/orders/"+str(added[1][0]),"manager").status_code,200)
            self.assertEqual(self.get("/orders/"+str(added[2][0]),"manager").status_code,404)
            self.assertEqual(self.get("/orders/history","farmer").status_code,200)
            with app.db() as c:
                for t,data in baseline.items():
                    self.assertEqual(app.rows(c,f"SELECT * FROM {t} ORDER BY id"),data)
                self.assertEqual(app.rows(c,"SELECT * FROM idempotency ORDER BY user_id,operation,key"),idempotency)
        finally:
            with app.db(True) as c:
                c.execute("DELETE FROM order_lines WHERE order_id IN (SELECT id FROM orders WHERE notes=?)",(fixture,))
                c.execute("DELETE FROM orders WHERE notes=?",(fixture,))
                c.execute("DELETE FROM users WHERE id=?",(second,))
    def test_notification_page_bounded_scope_and_filters(self):
        path="/notifications/page"
        self.assertEqual(self.client.get("/api/v1"+path).status_code,401)
        self.assertEqual(self.client.get("/api/v1"+path,headers={"Authorization":"Bearer unknown"}).status_code,401)
        with app.db() as c:
            users={r["email"].split("@")[0]:dict(r) for r in
                   c.execute("SELECT id,email,role,store_id FROM users")}
        fixture="Notification page QA"
        with app.db(True) as c:
            for role in self.auth:
                uid=users[role]["id"]
                c.executemany("INSERT INTO notifications(user_id,message,created,read,stock_store_id) VALUES(?,?,?,?,?)",
                    [(uid,fixture,app.now(),read,sid)
                     for read,sid in ((0,None),(1,None),(0,1),(1,1),(0,2),(1,2))])
            c.executemany("INSERT INTO notifications(user_id,message,created,read) VALUES(?,?,?,?)",
                [(users["manager"]["id"],fixture,app.now(),i%2) for i in range(617)])
        try:
            with app.db() as c:
                baseline=app.rows(c,"SELECT id,user_id,message,created,read,stock_store_id FROM notifications ORDER BY id DESC")
            def projection(row):
                n=dict(row)
                scope=n.pop("stock_store_id")
                if scope is not None: n.update(kind="stock_alert",store_id=scope)
                return n
            for role in self.auth:
                actor=users[role]
                scope=actor["store_id"] if actor["role"] in ("manager","staff") else None
                visible=[projection(n) for n in baseline if n["user_id"]==actor["id"] and
                         (n["stock_store_id"] is None or n["stock_store_id"]==scope)]
                unread=sum(n["read"]==0 for n in visible)
                default=self.get(path,role)
                self.assertEqual(default.status_code,200,default.text)
                self.assertEqual(default.json(),{"user_id":actor["id"],"total":len(visible),"unread":unread,
                    "count":len(visible),"mode":"all","limit":25,"before_id":None,
                    "items":visible[:25],"next_before_id":visible[24]["id"] if len(visible)>25 else None})
                self.assertEqual(default.headers.get("cache-control"),"no-store")
                for mode in ("all","unread","read"):
                    expected=[n for n in visible if mode=="all" or n["read"]==(0 if mode=="unread" else 1)]
                    items=[]
                    before=None
                    while True:
                        params=f"?mode={mode}&limit=50"+(f"&before_id={before}" if before is not None else "")
                        resp=self.get(path+params,role)
                        self.assertEqual(resp.status_code,200,resp.text)
                        page=resp.json()
                        self.assertEqual(set(page),{"user_id","total","unread","count","mode","limit","before_id","items","next_before_id"})
                        self.assertEqual((page["user_id"],page["total"],page["unread"],page["count"],page["mode"],page["limit"],page["before_id"]),
                            (actor["id"],len(visible),unread,len(expected),mode,50,before))
                        remaining=[n for n in expected if before is None or n["id"]<before]
                        self.assertEqual(page["items"],remaining[:50])
                        items+=page["items"]
                        next_id=remaining[49]["id"] if len(remaining)>50 else None
                        self.assertEqual(page["next_before_id"],next_id)
                        if next_id is None: break
                        before=next_id
                    self.assertEqual(items,expected)
                    self.assertEqual(len({n["id"] for n in items}),len(items))
                exhausted=self.get(path+"?before_id=1",role).json()
                self.assertEqual((exhausted["items"],exhausted["next_before_id"],exhausted["total"]),
                    ([],None,len(visible)))
                # Cursor is only a range restriction even if the supplied ID
                # belongs to another recipient or store.
                foreign_id=next(n["id"] for n in baseline if n["user_id"]!=actor["id"])
                foreign=self.get(path+f"?before_id={foreign_id}",role)
                self.assertEqual(foreign.status_code,200,foreign.text)
                self.assertEqual(foreign.json()["items"],[n for n in visible if n["id"]<foreign_id][:25])
                for query in ("?mode=other","?mode=","?mode=read&mode=all","?limit=0","?limit=51",
                              "?limit=01","?limit=1.5","?limit=1&limit=2","?before_id=0","?before_id=-1",
                              "?before_id=9007199254740992","?before_id=1e3","?before_id=1&before_id=2",
                              "?user_id=2","?store_id=2","?read=1"):
                    self.assertEqual(self.get(path+query,role).status_code,422,query)
            with app.db() as c:
                self.assertEqual(app.rows(c,"SELECT id,user_id,message,created,read,stock_store_id FROM notifications ORDER BY id DESC"),baseline)
            # An invalid scoped read flag must not yield misleading partial
            # counts even when it would be excluded from the selected page.
            with app.db(True) as c:
                malformed=app.insert_id(c,"INSERT INTO notifications(user_id,message,created,read,stock_store_id) VALUES(?,?,?,2,?)",
                    (users["manager"]["id"],fixture,app.now(),1))
            try:
                self.assertEqual(self.get(path+"?mode=read&before_id=1","manager").status_code,503)
                self.assertEqual(self.get(path,"manager2").status_code,200)
                with app.db(True) as c:
                    c.execute("UPDATE notifications SET stock_store_id=2 WHERE id=?",(malformed,))
                self.assertEqual(self.get(path,"manager").status_code,200)
            finally:
                with app.db(True) as c:
                    c.execute("DELETE FROM notifications WHERE id=?",(malformed,))
        finally:
            with app.db(True) as c:
                c.execute("DELETE FROM notifications WHERE message=?",(fixture,))

    def test_notification_summary_counts_and_scope(self):
        path="/notifications/summary"
        self.assertEqual(self.client.get("/api/v1"+path).status_code,401)
        self.assertEqual(self.client.get("/api/v1"+path,
            headers={"Authorization":"Bearer invalid-test-session"}).status_code,401)
        # Derive the expected counts from the independent test fixture's raw
        # rows. General notices are personal; stock alerts additionally need
        # the recipient's current store and an eligible role.
        with app.db() as c:
            users={r["email"].split("@")[0]:dict(r) for r in
                   c.execute("SELECT id,email,role,store_id FROM users")}
        fixture="Summary scope QA fixture"
        # The separate store's initial manager has no earlier notices in
        # this isolated scenario; zero is a verified count, not an error.
        response=self.get(path,"manager2")
        self.assertEqual(response.status_code,200,response.text)
        self.assertEqual(response.json(),{"user_id":users["manager2"]["id"],"total":0,"unread":0})
        with app.db(True) as c:
            for role in self.auth:
                uid=users[role]["id"]
                c.executemany(
                    "INSERT INTO notifications(user_id,message,created,read,stock_store_id) VALUES(?,?,?,?,?)",
                    [(uid,fixture,app.now(),read,store_id)
                     for read,store_id in ((0,None),(1,None),(0,1),(1,1),(0,2),(1,2))])
            uid=users["manager"]["id"]
            c.executemany(
                "INSERT INTO notifications(user_id,message,created,read) VALUES(?,?,?,?)",
                [(uid,fixture,app.now(),i%2) for i in range(1001)])
        try:
            with app.db() as c:
                before=app.rows(c,"SELECT id,user_id,read,stock_store_id FROM notifications ORDER BY id")
            for role,headers in self.auth.items():
                actor=users[role]
                visible=[n for n in before if n["user_id"]==actor["id"] and
                         (n["stock_store_id"] is None or
                          (actor["role"] in ("manager","staff") and n["stock_store_id"]==actor["store_id"]))]
                response=self.client.get("/api/v1"+path,headers=headers)
                self.assertEqual(response.status_code,200,response.text)
                self.assertEqual(response.json(),{"user_id":actor["id"],"total":len(visible),
                                                  "unread":sum(n["read"]==0 for n in visible)})
                self.assertEqual(response.headers.get("cache-control"),"no-store")
                if role=="manager":
                    self.assertGreater(response.json()["total"],1000)
                for query in ("?user_id=1","?store_id=2","?limit=1","?read=0",
                              "?user_id=1&user_id=2"):
                    self.assertEqual(self.client.get("/api/v1"+path+query,headers=headers).status_code,422)
            # Verify that reading the badge and rejecting invalid requests left
            # all notifications intact, including foreign recipient/store rows.
            with app.db() as c:
                self.assertEqual(app.rows(c,"SELECT id,user_id,read,stock_store_id FROM notifications ORDER BY id"),before)
            # SQLite legacy data lacks the PostgreSQL read=0/1 check.
            # Count must fail closed on a malformed eligible row, not on one
            # belonging to another recipient or an old store.
            with app.db(True) as c:
                malformed=app.insert_id(c,
                    "INSERT INTO notifications(user_id,message,created,read,stock_store_id) VALUES(?,?,?,2,?)",
                    (users["manager"]["id"],fixture,app.now(),1))
            try:
                self.assertEqual(self.get(path,"manager").status_code,503)
                self.assertEqual(self.get(path,"manager2").status_code,200)
                with app.db(True) as c:
                    c.execute("UPDATE notifications SET stock_store_id=2 WHERE id=?",(malformed,))
                self.assertEqual(self.get(path,"manager").status_code,200)
            finally:
                with app.db(True) as c:
                    c.execute("DELETE FROM notifications WHERE id=?",(malformed,))
            actor=users["manager2"]
            with app.db(True) as c:
                c.execute("UPDATE users SET store_id=1 WHERE id=?",(actor["id"],))
                c.execute("INSERT INTO notifications(user_id,message,created,read,stock_store_id) VALUES(?,?,?,0,1)",
                          (actor["id"],fixture,app.now()))
            try:
                with app.db() as c:
                    current=app.rows(c,"SELECT id,user_id,read,stock_store_id FROM notifications WHERE user_id=?",(actor["id"],))
                visible=[n for n in current if n["stock_store_id"] in (None,1)]
                response=self.get(path,"manager2")
                self.assertEqual(response.status_code,200,response.text)
                self.assertEqual(response.json(),{"user_id":actor["id"],"total":len(visible),
                                                  "unread":sum(n["read"]==0 for n in visible)})
            finally:
                with app.db(True) as c:
                    c.execute("UPDATE users SET store_id=? WHERE id=?",(actor["store_id"],actor["id"]))
        finally:
            with app.db(True) as c:
                c.execute("DELETE FROM notifications WHERE message=?",(fixture,))

    def test_order_reservation_cancel_and_retry(self):
        before=self.stock()
        body={"store_id":1,"lines":[{"listing_id":1,"quantity":2,"expected_unit_price":before["price"]}],"fulfillment":"Pickup","payment_method":"Cash","contact":"Synthetic contact"}
        result=self.post("/orders","farmer",body,"a")
        self.assertEqual(result.status_code,200,result.text)
        order=result.json()
        self.assertEqual(self.stock()["available"],before["available"]-2)
        self.assertEqual(self.post("/orders","farmer",body,"a").json()["id"],order["id"])
        self.assertEqual(self.post("/orders","farmer",{**body,"contact":"Different"},"a").status_code,409)
        self.assertEqual(self.post(f"/orders/{order['id']}/cancel","manager2",{"reason":"test"},"a").status_code,404)
        self.assertEqual(self.post(f"/orders/{order['id']}/cancel","farmer",{"reason":"test"},"a").status_code,200)
        self.assertEqual(self.stock()["available"],before["available"])
        self.assertEqual(self.post(f"/orders/{order['id']}/cancel","farmer",{"reason":"test"},"b").status_code,409)
    def test_partial_receipts_and_duplicate_prevention(self):
        before=self.stock(3)
        p=self.post("/purchase-orders","manager",{"supplier_id":1,"listing_id":3,"qty":100,"cost":10000,"eta":"2027-01-03"}).json()
        id=p["id"]
        self.assertEqual(self.post(f"/purchase-orders/{id}/approve","manager",{}).status_code,200)
        data={"accepted":60,"rejected":0,"lot":"TEST"}
        self.assertEqual(self.post(f"/purchase-orders/{id}/receipts","staff",data,"rec1").json()["status"],"Partial")
        self.assertEqual(self.post(f"/purchase-orders/{id}/receipts","staff",data,"rec1").status_code,200)
        self.assertEqual(self.stock(3)["on_hand"],before["on_hand"]+60)
        self.assertEqual(self.post(f"/purchase-orders/{id}/receipts","staff",{"accepted":41},"rec2").status_code,409)
        self.assertEqual(self.post(f"/purchase-orders/{id}/receipts","staff",{"accepted":40},"rec3").json()["status"],"Received")
        self.assertEqual(self.stock(3)["on_hand"],before["on_hand"]+100)
    def test_fulfill_payment_return_and_price_snapshot(self):
        before=self.stock(2)
        r=self.post("/orders","farmer",{"store_id":1,"lines":[{"listing_id":2,"quantity":2,"expected_unit_price":before["price"]}],"fulfillment":"Pickup","payment_method":"Cash","contact":"Synthetic contact"},"fulfill")
        self.assertEqual(r.status_code,200,r.text); o=r.json(); id=o["id"]
        self.assertEqual(self.client.patch("/api/v1/listings/2",json={"price":before["price"]+100},headers=self.auth["manager"]).status_code,200)
        self.assertEqual(self.post(f"/orders/{id}/confirm","staff",{}).status_code,200)
        self.assertEqual(self.post(f"/orders/{id}/prepare","staff",{}).status_code,200)
        self.assertEqual(self.post(f"/orders/{id}/handover","staff",{"notes":"Synthetic handover"}).status_code,200)
        self.assertEqual(self.stock(2)["on_hand"],before["on_hand"]-2)
        self.assertEqual(self.post(f"/orders/{id}/payment","staff",{"payment_status":"Paid"}).json()["payment_status"],"Paid")
        self.assertEqual(self.post(f"/orders/{id}/return","manager",{"line_id":o["lines"][0]["id"],"qty":1,"reason":"Inspected"}).status_code,200)
        self.assertEqual(self.stock(2)["on_hand"],before["on_hand"]-1)
        self.assertEqual(o["total"],before["price"]*2)
    def test_concurrent_orders_no_oversell(self):
        l=self.stock(5)
        body={"store_id":1,"lines":[{"listing_id":5,"quantity":l["available"],"expected_unit_price":l["price"]}],"fulfillment":"Pickup","payment_method":"Cash","contact":"Test"}
        with ThreadPoolExecutor(max_workers=2) as pool:
            results=list(pool.map(lambda k:self.post("/orders","farmer",body,k),["race1","race2"]))
        self.assertEqual(sorted(r.status_code for r in results),[200,409])
        self.assertEqual(self.stock(5)["available"],0)
    def test_no_partial_reservation_and_report(self):
        before=self.stock()
        body={"store_id":1,"lines":[{"listing_id":1,"quantity":1,"expected_unit_price":before["price"]},{"listing_id":2,"quantity":100000,"expected_unit_price":self.stock(2)["price"]}],"fulfillment":"Pickup","payment_method":"Cash","contact":"Test"}
        self.assertEqual(self.post("/orders","farmer",body,"no-partial").status_code,409)
        self.assertEqual(self.stock()["available"],before["available"])
        r=self.get("/reports","manager").json()
        self.assertEqual(r["sales"],sum(x["sales"] for x in r["trend"]))
        self.assertEqual(self.get("/reports/export","manager").status_code,200)
        self.assertEqual(self.get("/reports/export","farmer").status_code,403)
    def test_sales_detail_manager_only_and_reconciles_completed_line_population(self):
        day="2051-03-04"
        now=day+"T09:00:00+00:00"
        ids=[]
        try:
            with app.db(True) as db:
                def create(sid,status,stamp,lines):
                    oid=app.insert_id(db,"INSERT INTO orders(store_id,farmer_id,status,fulfillment,payment_method,contact,total,created,updated,completed_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
                                      (sid,2,status,"Pickup","Cash","PRIVATE QA CONTACT",12345,now,now,stamp))
                    ids.append(oid)
                    for lid,qty,price,returned in lines:
                        db.execute("INSERT INTO order_lines(order_id,listing_id,name,sku,unit,qty,price,returned) VALUES(?,?,?,?,?,?,?,?)",
                                   (oid,lid,"Synthetic snapshot","QA","bag",qty,price,returned))
                    return oid
                first=create(1,"Completed",now,[(1,3,12345,1),(3,1,999,1),(5,4,100,0)])
                foreign=create(2,"Completed",now,[(7,2,999,0)])
                create(1,"Cancelled",now,[(1,3,12345,0)])
                create(1,"Completed","2051-03-05T00:00:00+00:00",[(1,2,100,0)])
            path="/reports/sales-detail?date="+day+"&category=Seeds"
            r=self.get(path,"manager");self.assertEqual(r.status_code,200,r.text)
            detail=r.json();self.assertEqual((detail["store_id"],detail["date"],detail["category"]),(1,day,"Seeds"))
            items=detail["items"]
            self.assertEqual({x["order_id"] for x in items},{first})
            self.assertTrue(all(x["store_id"]==1 and x["date"]==day and x["category"]=="Seeds" for x in items))
            self.assertEqual({x["listing_id"] for x in items},{1,3})
            self.assertEqual(sum((x["qty"]-x["returned"])*x["price"] for x in items),24690)
            self.assertNotIn("PRIVATE QA CONTACT",r.text)
            daily=self.get(f"/reports?start={day}&end={day}&category=Seeds","manager").json()["trend"]
            self.assertEqual(daily,[{"date":day,"sales":24690,"units":2}])
            other=self.get(path,"manager2").json()
            self.assertEqual({x["order_id"] for x in other["items"]},{foreign})
            for role in ("admin","staff","farmer"):
                self.assertEqual(self.get(path,role).status_code,403)
            self.assertEqual(self.client.get("/api/v1"+path).status_code,401)
            for bad in (path+"&store_id=2",path+"&date="+day,path+"&category=Tools","/reports/sales-detail?date=2051-02-30"):
                self.assertEqual(self.get(bad,"manager").status_code,422)
            self.assertEqual(self.get("/reports/sales-detail?date=2051-03-06","manager").json()["items"],[])
            # Over-limit complete population is explicitly unavailable, never
            # returned as a truncated set that could be mistaken for totals.
            with app.db(True) as db:
                for _ in range(500): create(1,"Completed",now,[(1,1,1,0)])
            self.assertEqual(self.get(path,"manager").status_code,422)
        finally:
            with app.db(True) as db:
                for oid in ids:
                    db.execute("DELETE FROM order_lines WHERE order_id=?",(oid,))
                    db.execute("DELETE FROM orders WHERE id=?",(oid,))

    def test_stock_ledger_reconciliation(self):
        for l in self.get("/inventory","manager").json():
            ledger=self.get(f"/inventory/{l['id']}/movements","manager").json()
            self.assertEqual(sum(x["delta"] for x in ledger),l["on_hand"])
            self.assertEqual(l["on_hand"]-l["reserved"],l["available"])
if __name__=="__main__": unittest.main()
