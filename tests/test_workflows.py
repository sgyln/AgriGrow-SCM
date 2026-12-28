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
