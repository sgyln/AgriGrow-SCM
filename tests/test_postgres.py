"""Real PostgreSQL integration gate. Only runs with a dedicated disposable CI database."""
import os
import hashlib
import unittest
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch

TEST_URL = os.getenv("AGRIGROW_TEST_POSTGRES_URL")
@unittest.skipUnless(TEST_URL, "No disposable PostgreSQL CI database configured")
class PostgresIntegration(unittest.TestCase):
    def test_schema_and_live_transaction_workflow(self):
        import psycopg
        from psycopg.conninfo import conninfo_to_dict, make_conninfo
        from fastapi.testclient import TestClient
        import app
        from database import transaction
        info=conninfo_to_dict(TEST_URL)
        if info.get("host") not in ("127.0.0.1","localhost") or info.get("dbname")!="agrigrow_ci":
            self.fail("PostgreSQL test requires disposable loopback agrigrow_ci database.")
        with psycopg.connect(TEST_URL, autocommit=True) as owner:
            for role in ("anon","authenticated","service_role"):
                if not owner.execute("SELECT 1 FROM pg_roles WHERE rolname=%s",(role,)).fetchone():
                    # Fixed trusted role names from the tuple above.
                    owner.execute(f"CREATE ROLE {role} NOLOGIN")
            exists=owner.execute("SELECT 1 FROM pg_namespace WHERE nspname='agrigrow'").fetchone()
            self.assertIsNone(exists, "Test requires a fresh database (no existing agrigrow schema)")
            owner.execute((Path(__file__).parents[1]/"supabase_schema.sql").read_text(),prepare=False)
            self.assertFalse(owner.execute("SELECT has_schema_privilege('anon','agrigrow','USAGE')").fetchone()[0])
            self.assertFalse(owner.execute("SELECT has_schema_privilege('authenticated','agrigrow','USAGE')").fetchone()[0])
            # CI role separate from owner and restricted by the documented runtime grants.
            import secrets
            from psycopg import sql
            runtime_secret=secrets.token_urlsafe(24)
            owner.execute(sql.SQL("CREATE ROLE agrigrow_app LOGIN PASSWORD {}").format(sql.Literal(runtime_secret)))
            text=(Path(__file__).parents[1]/"supabase_schema.sql").read_text()
            grant_lines=[line[6:] for line in text.splitlines() if line.startswith("--    ") and not line.startswith("--    No UPDATE") and not line.startswith("--    snapshots")]
            grant_sql="\n".join(grant_lines)
            grant_sql=grant_sql[grant_sql.index("GRANT USAGE"):grant_sql.index("ALTER ROLE agrigrow_app SET search_path")+len("ALTER ROLE agrigrow_app SET search_path = agrigrow, pg_catalog;")]
            owner.execute(grant_sql,prepare=False)
            runtime=make_conninfo(TEST_URL,user="agrigrow_app",password=runtime_secret)
        with patch.dict(os.environ,{"AGRIGROW_DB_BACKEND":"supabase","AGRIGROW_ENV":"ci","DATABASE_URL":runtime},clear=False):
            app.init()
            with transaction(app.DB,True) as db:
                store=app.insert_id(db,"INSERT INTO stores(name,location) VALUES(?,?)",("CI Store","Synthetic"))
                manager=app.insert_id(db,"INSERT INTO users(name,email,hash,role,store_id) VALUES(?,?,?,?,?)",("CI Manager","ci-manager@test.invalid",app.password("CI-manager-test-password"),"manager",store))
                farmer=app.insert_id(db,"INSERT INTO users(name,email,hash,role,store_id) VALUES(?,?,?,?,?)",("CI Farmer","ci-farmer@test.invalid",app.password("CI-farmer-test-password"),"farmer",None))
                listing=app.insert_id(db,"INSERT INTO listings(store_id,sku,name,category,unit,price,on_hand) VALUES(?,?,?,?,?,?,?)",(store,"CI-1","CI seeds","Seeds","bag",12000,5))
                db.execute("INSERT INTO movements(listing_id,delta,kind,source,actor,reason,created) VALUES(?,?,?,?,?,?,?)",(listing,5,"Opening","CI","CI","Fixture",app.now()))
            with TestClient(app.app) as client:
                self.assertEqual(client.get("/api/v1/health").json()["database"],"supabase")
                self.assertFalse(client.get("/api/v1/config").json()["demo"])
                self.assertEqual(client.post("/api/v1/auth/demo-sign-in",json={"role":"admin"}).status_code,404)
                def auth(email,secret):
                    r=client.post("/api/v1/auth/sign-in",json={"email":email,"password":secret})
                    self.assertEqual(r.status_code,200,r.text)
                    return {"Authorization":"Bearer "+r.json()["token"]}
                fh=auth("ci-farmer@test.invalid","CI-farmer-test-password")
                mh=auth("ci-manager@test.invalid","CI-manager-test-password")
                payload={"store_id":store,"lines":[{"listing_id":listing,"quantity":5,"expected_unit_price":12000}],"fulfillment":"Pickup","payment_method":"Cash","contact":"Synthetic"}
                def order(k):return client.post("/api/v1/orders",json=payload,headers={**fh,"Idempotency-Key":k})
                with ThreadPoolExecutor(max_workers=2) as pool:
                    results=list(pool.map(order,["ci-race-one","ci-race-two"]))
                self.assertEqual(sorted(r.status_code for r in results),[200,409])
                success=next(r for r in results if r.status_code==200).json()
                for action in ("confirm","prepare","handover"):
                    r=client.post(f"/api/v1/orders/{success['id']}/{action}",json={},headers={**mh,"Idempotency-Key":"ci-"+action})
                    self.assertEqual(r.status_code,200,r.text)
                inventory=client.get("/api/v1/inventory",headers=mh).json()
                self.assertEqual(inventory[0]["on_hand"],0)
                self.assertEqual(inventory[0]["reserved"],0)
                reports=client.get("/api/v1/reports",headers=mh).json()
                self.assertEqual(reports["sales"],60000)
                self.assertEqual(client.get("/api/v1/reports/export",headers=mh).status_code,200)
                self.assertEqual(client.get("/api/v1/reports",headers=fh).status_code,403)
                # Procurement runs against the same restricted role, in the disposable DB.
                supplier=client.post("/api/v1/suppliers",headers=mh,json={"name":"CI supplier","lead_days":2})
                self.assertEqual(supplier.status_code,200,supplier.text)
                product=client.post("/api/v1/listings",headers=mh,json={"sku":"CI-PO","name":"CI receipt seeds","category":"Seeds","unit":"bag","price":1000,"threshold":1})
                self.assertEqual(product.status_code,200,product.text)
                purchase=client.post("/api/v1/purchase-orders",headers=mh,json={"listing_id":product.json()["id"],"supplier_id":supplier.json()["id"],"qty":3,"cost":500,"eta":"2027-01-01"})
                self.assertEqual(purchase.status_code,200,purchase.text)
                po_path="/api/v1/purchase-orders/"+str(purchase.json()["id"])
                supplier_id=supplier.json()["id"]
                supplier_path=f"/api/v1/suppliers/{supplier_id}"
                def current_supplier():
                    return next(s for s in client.get("/api/v1/suppliers",headers=mh).json() if s["id"]==supplier_id)
                def supplier_snapshot(row):
                    return {k:row[k] for k in ("name","contact","lead_days","active")}
                def supplier_audit_count():
                    with transaction(app.DB) as db:
                        return db.execute("SELECT COUNT(*) AS n FROM audit WHERE entity='Supplier' AND ref=?",(supplier_id,)).fetchone()["n"]
                original_supplier=supplier_snapshot(current_supplier())
                self.assertEqual(original_supplier,{"name":"CI supplier","contact":"","lead_days":2,"active":1})
                original_supplier_audit_count=supplier_audit_count()
                deactivated_supplier={"name":"CI updated supplier","contact":"Synthetic contact","lead_days":0,"active":0}
                supplier_change={**deactivated_supplier,"expected":original_supplier}
                self.assertEqual(client.patch(supplier_path,headers=fh,json=supplier_change).status_code,403)
                self.assertEqual(client.patch(supplier_path,headers=mh,json={**supplier_change,"active":True}).status_code,422)
                unchanged_supplier=client.patch(supplier_path,headers=mh,json={**original_supplier,"expected":original_supplier})
                self.assertEqual(unchanged_supplier.status_code,200,unchanged_supplier.text)
                self.assertEqual(supplier_audit_count(),original_supplier_audit_count)
                # Both editors start from the same exact row: one transaction
                # commits and the other cannot overwrite it with stale data.
                def supplier_edit(days):
                    return client.patch(supplier_path,headers=mh,json={**supplier_change,"lead_days":days})
                with ThreadPoolExecutor(max_workers=2) as pool:
                    edit_results=list(pool.map(supplier_edit,[0,1]))
                self.assertEqual(sorted(r.status_code for r in edit_results),[200,409])
                confirmed_supplier=next(r.json() for r in edit_results if r.status_code==200)
                self.assertEqual(confirmed_supplier["id"],supplier_id)
                self.assertEqual(confirmed_supplier["store_id"],store)
                self.assertEqual(confirmed_supplier["active"],0)
                self.assertEqual(confirmed_supplier["name"],deactivated_supplier["name"])
                self.assertEqual(current_supplier(),confirmed_supplier)
                self.assertEqual(supplier_audit_count(),original_supplier_audit_count+1)
                self.assertEqual(client.patch(supplier_path,headers=mh,json=supplier_change).status_code,409)
                self.assertEqual(supplier_audit_count(),original_supplier_audit_count+1)
                blocked_purchase=client.post("/api/v1/purchase-orders",headers=mh,json={"listing_id":product.json()["id"],"supplier_id":supplier_id,"qty":1,"cost":500,"eta":"2027-01-01"})
                self.assertEqual(blocked_purchase.status_code,404)
                before_receipts=client.get(po_path,headers=mh).json()
                self.assertEqual((before_receipts["supplier_id"],before_receipts["supplier"],before_receipts["status"]),(supplier_id,deactivated_supplier["name"],"Draft"))
                self.assertEqual(client.post(po_path+"/approve",headers=mh).status_code,200)
                self.assertEqual(client.get(po_path,headers=fh).status_code,403)
                receipt={"accepted":2,"rejected":1,"lot":"CI lot","expiry":"2027-02-01","reason":"Damaged"}
                h={**mh,"Idempotency-Key":"ci-receipt"}
                invalid=client.post(po_path+"/receipts",headers=h,json={**receipt,"expiry":"2027-02-30"})
                self.assertEqual(invalid.status_code,422,invalid.text)
                r=client.post(po_path+"/receipts",headers=h,json=receipt)
                self.assertEqual(r.status_code,200,r.text)
                self.assertEqual(client.post(po_path+"/receipts",headers=h,json=receipt).json(),r.json())
                detail=client.get(po_path,headers=mh).json()
                self.assertEqual((detail["received"],detail["outstanding"],detail["rejected_total"]),(2,1,1))
                self.assertTrue(detail["history_reconciled"])
                self.assertEqual(len(detail["receipt_history"]),1)
                self.assertEqual(detail["receipt_history"][0]["id"],r.json()["receipt_id"])
                self.assertEqual(client.post(po_path+"/receipts",headers={**mh,"Idempotency-Key":"ci-final-receipt"},json={"accepted":1}).status_code,200)
                historical_po=client.get(po_path,headers=mh).json()
                self.assertEqual((historical_po["supplier_id"],historical_po["status"]),(supplier_id,"Received"))
                self.assertTrue(historical_po["history_reconciled"])
                saved_snapshot=supplier_snapshot(current_supplier())
                reopened=client.patch(supplier_path,headers=mh,json={**saved_snapshot,"active":1,"expected":saved_snapshot})
                self.assertEqual(reopened.status_code,200,reopened.text)
                self.assertEqual(reopened.json()["active"],1)
                inv=next(x for x in client.get("/api/v1/inventory",headers=mh).json() if x["id"]==product.json()["id"])
                self.assertEqual(inv["on_hand"],3)
                # Reauthorize idempotency replays after an assignment change.
                # All membership changes are synthetic, in the disposable CI DB.
                order_path="/api/v1/orders/"+str(success["id"])
                adjust_path="/api/v1/inventory/"+str(product.json()["id"])+"/adjust"
                adjustment={"delta":1,"reason":"CI replay fixture"}
                returned={"line_id":success["lines"][0]["id"],"qty":1,"reason":"CI return fixture"}
                operations=[
                    (adjust_path,adjustment,"ci-replay-adjust"),
                    (order_path+"/return",returned,"ci-replay-return"),
                    (order_path+"/payment",{"payment_status":"Paid"},"ci-replay-payment"),
                ]
                def action(path,body,key):
                    return client.post(path,headers={**mh,"Idempotency-Key":key},json=body)
                for op in operations:
                    result=action(*op)
                    self.assertEqual(result.status_code,200,result.text)
                    self.assertEqual(action(*op).json(),result.json())
                def replay_state():
                    with transaction(app.DB) as db:
                        return (
                            app.rows(db,"SELECT id,on_hand,reserved FROM listings ORDER BY id"),
                            app.rows(db,"SELECT id,status,payment_status,updated FROM orders ORDER BY id"),
                            app.rows(db,"SELECT id,returned FROM order_lines ORDER BY id"),
                            [db.execute(f"SELECT COUNT(*) AS n FROM {table}").fetchone()["n"]
                             for table in ("audit","movements","notifications","idempotency")],
                        )
                with transaction(app.DB,True) as db:
                    db.execute("UPDATE users SET role='staff' WHERE id=?",(manager,))
                mh=auth("ci-manager@test.invalid","CI-manager-test-password")
                baseline=replay_state()
                for op in operations[:2]:
                    self.assertEqual(action(*op).status_code,403)
                self.assertEqual(action(*operations[2]).status_code,200)
                self.assertEqual(replay_state(),baseline)
                with transaction(app.DB,True) as db:
                    second_store=app.insert_id(db,"INSERT INTO stores(name,location) VALUES(?,?)",("CI second store","Synthetic"))
                    db.execute("UPDATE users SET role='manager',store_id=? WHERE id=?",(second_store,manager))
                mh=auth("ci-manager@test.invalid","CI-manager-test-password")
                baseline=replay_state()
                self.assertEqual(client.patch(supplier_path,headers=mh,json=supplier_change).status_code,404)
                for op in operations+[(order_path+"/confirm",{},"ci-confirm"),
                                      (order_path+"/prepare",{},"ci-prepare"),
                                      (order_path+"/handover",{},"ci-handover")]:
                    self.assertEqual(action(*op).status_code,404)
                    self.assertEqual(action(op[0],{**op[1],"extra":"changed"},op[2]).status_code,404)
                    self.assertEqual(action(op[0],op[1],op[2]+"-fresh").status_code,404)
                self.assertEqual(replay_state(),baseline)
                with transaction(app.DB,True) as db:
                    db.execute("UPDATE users SET store_id=? WHERE id=?",(store,manager))
                mh=auth("ci-manager@test.invalid","CI-manager-test-password")
                # Capture an authenticated manager before a concurrent revocation.
                # The operation must check the committed session state after the
                # PostgreSQL advisory write lock, rather than reuse the old identity.
                from fastapi import HTTPException
                from threading import Event
                identity=app.auth(mh["Authorization"])
                started=Event()
                def stale_adjustment():
                    started.set()
                    return app.adjustment(listing,{"delta":1,"reason":"CI stale actor"},identity,"ci-stale")
                with ThreadPoolExecutor(max_workers=1) as pool:
                    with transaction(app.DB,True) as db:
                        self.assertEqual(db.execute("SHOW transaction_isolation").fetchone()["transaction_isolation"],"read committed")
                        db.execute("UPDATE stores SET active=0 WHERE id=?",(store,))
                        db.execute("DELETE FROM sessions WHERE user_id=?",(manager,))
                        pending=pool.submit(stale_adjustment)
                        self.assertTrue(started.wait(timeout=5))
                    with self.assertRaises(HTTPException) as denied:
                        pending.result(timeout=20)
                    self.assertEqual(denied.exception.status_code,401)
                with transaction(app.DB) as db:
                    self.assertEqual(db.execute("SELECT on_hand FROM listings WHERE id=?",(listing,)).fetchone()["on_hand"],1)
                    self.assertIsNone(db.execute("SELECT 1 FROM idempotency WHERE user_id=? AND key=?",(manager,"ci-stale")).fetchone())
                self.assertEqual(client.get("/api/v1/inventory",headers=mh).status_code,401)
                # Password rotation uses the existing least-privilege grants:
                # verify current credentials, update only the actor, revoke sessions.
                fh2=auth("ci-farmer@test.invalid","CI-farmer-test-password")
                path="/api/v1/auth/change-password"
                result=client.post(path,headers=fh,json={"current_password":"wrong-ci-password","new_password":"CI-rotated-test-password"})
                self.assertEqual(result.status_code,403,result.text)
                result=client.post(path,headers=fh,json={"current_password":"CI-farmer-test-password","new_password":"CI-rotated-test-password"})
                self.assertEqual(result.status_code,200,result.text)
                for issued in (fh,fh2):
                    self.assertEqual(client.get("/api/v1/me",headers=issued).status_code,401)
                self.assertEqual(client.post("/api/v1/auth/sign-in",json={"email":"ci-farmer@test.invalid","password":"CI-farmer-test-password"}).status_code,401)
                self.assertEqual(client.get("/api/v1/me",headers=auth("ci-farmer@test.invalid","CI-rotated-test-password")).status_code,200)


if __name__=="__main__": unittest.main()
