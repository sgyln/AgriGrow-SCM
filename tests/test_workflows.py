import os
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from fastapi.testclient import TestClient
os.environ["AGRIGROW_DB_BACKEND"]="sqlite"
SEED_SECRET="Test-only-seed-secret-2026"
os.environ["AGRIGROW_SEED_PASSWORD"]=SEED_SECRET
import app
EMAIL={"manager":"kaye@agrigrow.ph","staff":"symon@agrigrow.ph","farmer":"asha@agrigrow.ph","admin":"sapugay@agrigrow.ph","manager2":"manager2@test.invalid"}

class Workflows(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp=tempfile.TemporaryDirectory()
        app.DB=Path(cls.temp.name)/"test.db"
        cls.client=TestClient(app.app)
        cls.client.__enter__()
        with app.db(True) as c:
            kaye=app.one(c,"SELECT hash FROM users WHERE email=?",(EMAIL["manager"],))
            c.execute("INSERT INTO users(name,email,hash,role,store_id) VALUES(?,?,?,?,?)",("Second store test manager",EMAIL["manager2"],kaye["hash"],"manager",2))
        cls.auth={}
        for role in ("manager","manager2","farmer","staff","admin"):
            response=cls.client.post("/api/v1/auth/sign-in",json={"email":EMAIL[role],"password":SEED_SECRET})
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
    def test_stock_ledger_reconciliation(self):
        for l in self.get("/inventory","manager").json():
            ledger=self.get(f"/inventory/{l['id']}/movements","manager").json()
            self.assertEqual(sum(x["delta"] for x in ledger),l["on_hand"])
            self.assertEqual(l["on_hand"]-l["reserved"],l["available"])
if __name__=="__main__": unittest.main()
