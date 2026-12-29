"""Real PostgreSQL integration gate. Only runs with a dedicated disposable CI database."""
import csv
import io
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
            for _ in range(2):
                owner.execute((Path(__file__).parents[1]/"notification_scope_v1.sql").read_text(),prepare=False)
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
                stock_notices=client.get("/api/v1/notifications",headers=mh).json()
                self.assertEqual(len(stock_notices),1)
                self.assertEqual(stock_notices[0]["kind"],"stock_alert")
                self.assertEqual(stock_notices[0]["store_id"],store)
                self.assertIn("Out of stock; 0 bag available",stock_notices[0]["message"])
                self.assertEqual(client.post("/api/v1/notifications/read",headers=mh,json={}).status_code,200)
                self.assertEqual(client.get("/api/v1/notifications",headers=mh).json()[0]["read"],1)
                self.assertTrue(all("kind" not in n for n in client.get("/api/v1/notifications",headers=fh).json()))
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
                supplier_key="ci-supplier-create"
                supplier_payload={"name":"CI supplier","lead_days":2}
                supplier_headers={**mh,"Idempotency-Key":supplier_key}
                with transaction(app.DB) as db:
                    creation_before={table: db.execute(f"SELECT COUNT(*) AS n FROM {table}").fetchone()["n"]
                                     for table in ("suppliers","audit","idempotency")}
                def create_supplier(_=None):
                    return client.post("/api/v1/suppliers",headers=supplier_headers,json=supplier_payload)
                with ThreadPoolExecutor(max_workers=2) as pool:
                    creates=list(pool.map(create_supplier,range(2)))
                supplier=creates[0]
                for response in creates:
                    self.assertEqual(response.status_code,200,response.text)
                    self.assertEqual(response.json(),{"id":supplier.json()["id"],"request_key":supplier_key})
                self.assertEqual(client.post("/api/v1/suppliers",headers=supplier_headers,
                    json={"name":"  CI supplier  ","contact":"","lead_days":2}).json(),supplier.json())
                self.assertEqual(client.post("/api/v1/suppliers",headers=supplier_headers,
                    json={**supplier_payload,"lead_days":3}).status_code,409)
                self.assertEqual(client.post("/api/v1/suppliers",headers={**mh,"Idempotency-Key":" "},
                    json=supplier_payload).status_code,422)
                self.assertEqual(client.post("/api/v1/suppliers",headers={**fh,"Idempotency-Key":supplier_key},
                    json=supplier_payload).status_code,403)
                receipt_path="/api/v1/suppliers/creation-receipt"
                receipt=client.get(receipt_path,headers=supplier_headers)
                self.assertEqual(receipt.status_code,200,receipt.text)
                self.assertEqual(receipt.json(),supplier.json())
                self.assertEqual(receipt.headers.get("cache-control"),"no-store")
                self.assertEqual(client.get(receipt_path,headers={**mh,"Idempotency-Key":"missing"}).status_code,404)
                self.assertEqual(client.get(receipt_path,headers=mh).status_code,422)
                self.assertEqual(client.get(receipt_path,headers={**fh,"Idempotency-Key":supplier_key}).status_code,403)
                self.assertEqual(client.get(receipt_path,headers=supplier_headers,params={"store_id":store}).status_code,422)
                with transaction(app.DB) as db:
                    for table,count in creation_before.items():
                        self.assertEqual(db.execute(f"SELECT COUNT(*) AS n FROM {table}").fetchone()["n"],count+1,table)
                product_payload={"sku":"CI-PO","name":"CI receipt seeds","category":"Seeds","unit":"bag","price":1000,"threshold":1}
                product_headers={**mh,"Idempotency-Key":"ci-listing-create"}
                with transaction(app.DB) as db:
                    listing_before={table:db.execute(f"SELECT COUNT(*) AS n FROM {table}").fetchone()["n"]
                                    for table in ("listings","audit","idempotency","notifications")}
                def create_product(_):
                    return client.post("/api/v1/listings",headers=product_headers,json=product_payload)
                with ThreadPoolExecutor(max_workers=2) as pool:
                    products=list(pool.map(create_product,range(2)))
                product=products[0]
                for response in products:
                    self.assertEqual(response.status_code,200,response.text)
                    self.assertEqual(response.json(),product.json())
                self.assertEqual(product.json()["request_key"],"ci-listing-create")
                self.assertEqual(client.post("/api/v1/listings",headers=product_headers,
                    json={**product_payload,"sku":" CI-PO "}).json(),product.json())
                self.assertEqual(client.post("/api/v1/listings",headers=product_headers,
                    json={**product_payload,"price":1001}).status_code,409)
                self.assertEqual(client.post("/api/v1/listings",headers={**mh,"Idempotency-Key":"ci-listing-another"},
                    json=product_payload).status_code,409)
                self.assertEqual(client.post("/api/v1/listings",headers={**fh,"Idempotency-Key":"ci-listing-create"},
                    json=product_payload).status_code,403)
                with transaction(app.DB) as db:
                    for table,count in listing_before.items():
                        self.assertEqual(db.execute(f"SELECT COUNT(*) AS n FROM {table}").fetchone()["n"],count+1,table)
                listing_path=f"/api/v1/listings/{product.json()['id']}"
                expected={"price":1000,"threshold":1,"active":1}
                change={**expected,"price":1001,"expected":expected}
                self.assertEqual(client.patch(listing_path,headers=fh,json=change).status_code,403)
                self.assertEqual(client.patch(listing_path,headers=mh,json={**change,"expected":{**expected,"active":True}}).status_code,422)
                self.assertEqual(client.patch(listing_path,headers=mh,json=change).status_code,200)
                with transaction(app.DB) as db:
                    n=db.execute("SELECT COUNT(*) AS n FROM audit WHERE entity='Listing' AND ref=?",(product.json()["id"],)).fetchone()["n"]
                stale=client.patch(listing_path,headers=mh,json={**change,"threshold":9})
                self.assertEqual(stale.status_code,409,stale.text)
                current={**expected,"price":1001}
                self.assertEqual(client.patch(listing_path,headers=mh,json={**current,"expected":current}).status_code,200)
                with transaction(app.DB) as db:
                    self.assertEqual(db.execute("SELECT COUNT(*) AS n FROM audit WHERE entity='Listing' AND ref=?",(product.json()["id"],)).fetchone()["n"],n)
                self.assertEqual(client.patch(listing_path,headers=mh,json={**expected,"expected":current}).status_code,200)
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
                # Canonical PostgreSQL contact is NOT NULL. A valid legacy
                # snapshot with raw NULL must conflict with the stored blank
                # text, not be normalized into authorization to overwrite it.
                stale_null={**original_supplier,"contact":None}
                stale_edit=client.patch(supplier_path,headers=mh,json={**supplier_change,"expected":stale_null})
                self.assertEqual(stale_edit.status_code,409,stale_edit.text)
                self.assertEqual(client.patch(supplier_path,headers=mh,json={**supplier_change,"contact":None}).status_code,422)
                for invalid_contact in ([],{},True,0,"x"*501):
                    invalid=client.patch(supplier_path,headers=mh,json={**supplier_change,
                        "expected":{**original_supplier,"contact":invalid_contact}})
                    self.assertEqual(invalid.status_code,422,invalid.text)
                self.assertEqual(supplier_snapshot(current_supplier()),original_supplier)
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
                # Replays acknowledge the same creation after a profile change,
                # without rewriting data or inserting another audit record.
                self.assertEqual(create_supplier().json(),supplier.json())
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
                lotpath=f"/api/v1/inventory/{product.json()['id']}/receipt-lots"
                self.assertEqual(client.get(lotpath,headers=fh).status_code,403)
                first_page=client.get(lotpath+"?limit=1",headers=mh)
                self.assertEqual(first_page.status_code,200,first_page.text)
                first_page=first_page.json()
                self.assertEqual(first_page["items"][0]["expiry"],"")
                self.assertEqual(first_page["next_before_id"],first_page["items"][0]["id"])
                second_page=client.get(lotpath+f"?limit=1&before_id={first_page['next_before_id']}",headers=mh).json()
                self.assertEqual(second_page["items"][0]["id"],r.json()["receipt_id"])
                self.assertIsNone(second_page["next_before_id"])
                filtered=client.get(lotpath+"?expiry_through=2027-02-01",headers=mh).json()
                self.assertEqual(filtered["items"],second_page["items"])
                self.assertEqual(set(filtered["items"][0]),{"id","po_id","store_id","listing_id","accepted","rejected","lot","expiry","created"})
                self.assertEqual(client.get(lotpath+"?store_id=2",headers=mh).status_code,422)
                saved_snapshot=supplier_snapshot(current_supplier())
                reopened=client.patch(supplier_path,headers=mh,json={**saved_snapshot,"active":1,"expected":saved_snapshot})
                self.assertEqual(reopened.status_code,200,reopened.text)
                self.assertEqual(reopened.json()["active"],1)
                inv=next(x for x in client.get("/api/v1/inventory",headers=mh).json() if x["id"]==product.json()["id"])
                self.assertEqual(inv["on_hand"],3)
                # Owner-only preview in the disposable CI database. Seed a real
                # rejected-only receipt (zero accepted stock) via the legacy API.
                rejected_po=client.post("/api/v1/purchase-orders",headers=mh,json={
                    "listing_id":product.json()["id"],"supplier_id":supplier_id,
                    "qty":2,"cost":700,"eta":"2027-02-01"})
                self.assertEqual(rejected_po.status_code,200,rejected_po.text)
                rejected_path="/api/v1/purchase-orders/"+str(rejected_po.json()["id"])
                self.assertEqual(client.post(rejected_path+"/approve",headers=mh).status_code,200)
                rejection=client.post(rejected_path+"/receipts",headers={**mh,"Idempotency-Key":"ci-reject-only"},
                                      json={"accepted":0,"rejected":2,"reason":"CI rejected-only fixture"})
                self.assertEqual(rejection.status_code,200,rejection.text)
                self.assertEqual((rejection.json()["received"],rejection.json()["status"]),(0,"Partial"))
                # Exercise unmoved Draft/Approved lines as well as reconciled
                # Received and rejected-only Partial; no history is fabricated.
                for state in ("Draft","Approved"):
                    pending_po=client.post("/api/v1/purchase-orders",headers=mh,json={
                        "listing_id":product.json()["id"],"supplier_id":supplier_id,
                        "qty":4,"cost":800,"eta":"2027-03-01"})
                    self.assertEqual(pending_po.status_code,200,pending_po.text)
                    if state=="Approved":
                        approved=client.post("/api/v1/purchase-orders/"+str(pending_po.json()["id"])+"/approve",headers=mh)
                        self.assertEqual(approved.status_code,200,approved.text)
                def unchanged_report():
                    response=client.get("/api/v1/reports",headers=mh)
                    self.assertEqual(response.status_code,200,response.text)
                    report=response.json()
                    report.pop("refreshed_at",None)
                    report["inventory"]=sorted(report["inventory"],key=lambda x:x["id"])
                    return report
                report_before_preview=unchanged_report()
                preview=(Path(__file__).parents[1]/"procurement_v2_preview.sql").read_text()
                # The guard runs before any schema DDL, even on another local DB.
                with psycopg.connect(make_conninfo(TEST_URL,dbname="postgres"),autocommit=True) as wrong_db:
                    with self.assertRaisesRegex(psycopg.errors.InsufficientPrivilege,"requires disposable agrigrow_ci"):
                        wrong_db.execute(preview,prepare=False)
                    wrong_db.execute("ROLLBACK")
                with psycopg.connect(TEST_URL,autocommit=True) as owner:
                    def legacy_snapshot():
                        # Check full row contents, not just aggregate counts.
                        return {table:owner.execute(f"SELECT * FROM agrigrow.{table} ORDER BY id").fetchall()
                                for table in ("pos","receipts","movements","listings","audit")} | {
                            "idempotency":owner.execute("SELECT * FROM agrigrow.idempotency ORDER BY user_id,operation,key").fetchall()}
                    before_preview=legacy_snapshot()
                    def reject_preview(message):
                        with self.assertRaisesRegex(psycopg.Error,message):
                            owner.execute(preview,prepare=False)
                        owner.execute("ROLLBACK")
                        self.assertEqual(owner.execute("""SELECT to_regclass('agrigrow.po_headers_v2'),
                            to_regclass('agrigrow.po_header_lines_v2')""").fetchone(),(None,None))
                        self.assertEqual(owner.execute("""SELECT count(*) FROM pg_constraint
                            WHERE conrelid='agrigrow.pos'::regclass AND conname LIKE 'po_v2_%'""").fetchone()[0],0)
                    # Two independently corrupted legacy snapshots must fail
                    # before DDL/backfill and must not repair any business data.
                    poid=purchase.json()["id"]
                    owner.execute("UPDATE agrigrow.pos SET received=2,status='Partial' WHERE id=%s",(poid,))
                    reject_preview("unreconciled PO receipt history")
                    self.assertEqual(owner.execute("SELECT received,status FROM agrigrow.pos WHERE id=%s",(poid,)).fetchone(),(2,"Partial"))
                    owner.execute("UPDATE agrigrow.pos SET received=3,status='Received' WHERE id=%s",(poid,))
                    receipt_ref=f"REC-{r.json()['receipt_id']}"
                    owner.execute("UPDATE agrigrow.movements SET delta=3 WHERE source=%s",(receipt_ref,))
                    reject_preview("unreconciled receipt stock movement")
                    self.assertEqual(owner.execute("SELECT delta FROM agrigrow.movements WHERE source=%s",(receipt_ref,)).fetchone()[0],3)
                    owner.execute("UPDATE agrigrow.movements SET delta=2 WHERE source=%s",(receipt_ref,))
                    self.assertEqual(legacy_snapshot(),before_preview)

                    owner.execute(preview,prepare=False)
                    self.assertEqual(legacy_snapshot(),before_preview)
                    expected=owner.execute("""SELECT id,store_id,supplier_id,eta,created,listing_id,1
                        FROM agrigrow.pos ORDER BY id""").fetchall()
                    self.assertEqual(len(expected),4)
                    self.assertEqual(owner.execute("""SELECT h.legacy_po_id,h.store_id,h.supplier_id,h.eta,h.created,l.listing_id,l.line_no
                        FROM agrigrow.po_headers_v2 h JOIN agrigrow.po_header_lines_v2 l
                        ON l.header_id=h.id AND l.po_id=h.legacy_po_id ORDER BY h.legacy_po_id""").fetchall(),expected)
                    snapshots=owner.execute("SELECT * FROM agrigrow.po_headers_v2 ORDER BY id").fetchall()
                    with self.assertRaisesRegex(psycopg.Error,"preview already exists"):
                        owner.execute(preview,prepare=False)
                    owner.execute("ROLLBACK")
                    self.assertEqual(owner.execute("SELECT * FROM agrigrow.po_headers_v2 ORDER BY id").fetchall(),snapshots)
                    # Migration creates NO permission for either runtime or
                    # exposed API roles, including the identity sequence.
                    for role in ("agrigrow_app","anon","authenticated","service_role"):
                        for table in ("agrigrow.po_headers_v2","agrigrow.po_header_lines_v2"):
                            for privilege in ("SELECT","INSERT","UPDATE","DELETE","TRUNCATE","REFERENCES","TRIGGER"):
                                self.assertFalse(owner.execute("SELECT has_table_privilege(%s,%s,%s)",(role,table,privilege)).fetchone()[0])
                        for privilege in ("SELECT","USAGE","UPDATE"):
                            self.assertFalse(owner.execute("SELECT has_sequence_privilege(%s,'agrigrow.po_headers_v2_id_seq',%s)",(role,privilege)).fetchone()[0])

                    # Test the proposed v2 pure read projection using actual
                    # owner-only rows from the disposable preview, not an
                    # application route or a new runtime capability. Read each
                    # source independently so the projector verifies membership,
                    # supplier, listing, receipt and ledger correspondence.
                    from psycopg.rows import dict_row
                    from purchasing_v2 import ProjectionError, load_preview_purchase_order, project_purchase_order

                    def projection_snapshot(hid):
                        with owner.cursor(row_factory=dict_row) as cur:
                            header=cur.execute("""SELECT * FROM agrigrow.po_headers_v2
                                WHERE id=%s""",(hid,)).fetchone()
                            return dict(
                                header=header,
                                supplier=cur.execute("""SELECT id,store_id,name FROM agrigrow.suppliers
                                    WHERE id=%s""",(header["supplier_id"],)).fetchone(),
                                memberships=cur.execute("""SELECT * FROM agrigrow.po_header_lines_v2
                                    WHERE header_id=%s ORDER BY line_no""",(hid,)).fetchall(),
                                lines=cur.execute("""SELECT p.* FROM agrigrow.pos p
                                    JOIN agrigrow.po_header_lines_v2 l ON l.po_id=p.id
                                    WHERE l.header_id=%s ORDER BY p.id""",(hid,)).fetchall(),
                                listings=cur.execute("""SELECT p.id,p.store_id,p.sku,p.name,p.unit
                                    FROM agrigrow.listings p JOIN agrigrow.po_header_lines_v2 l ON l.listing_id=p.id
                                    WHERE l.header_id=%s ORDER BY p.id""",(hid,)).fetchall(),
                                receipts=cur.execute("""SELECT r.* FROM agrigrow.receipts r
                                    JOIN agrigrow.po_header_lines_v2 l ON l.po_id=r.po_id
                                    WHERE l.header_id=%s ORDER BY r.id""",(hid,)).fetchall(),
                                movements=cur.execute("""SELECT m.id,m.listing_id,m.delta,m.kind,m.source,m.created
                                    FROM agrigrow.movements m JOIN agrigrow.receipts r ON m.source='REC-' || r.id::text
                                    JOIN agrigrow.po_header_lines_v2 l ON l.po_id=r.po_id
                                    WHERE l.header_id=%s ORDER BY m.id""",(hid,)).fetchall())
                    def assert_staff_redacted(value):
                        if isinstance(value,dict):
                            self.assertTrue({"cost","ordered_cost"}.isdisjoint(value))
                            for child in value.values():
                                assert_staff_redacted(child)
                        elif isinstance(value,list):
                            for child in value:
                                assert_staff_redacted(child)
                    seen_states=set()
                    for hid,pid in owner.execute("""SELECT id,legacy_po_id
                        FROM agrigrow.po_headers_v2 ORDER BY id""").fetchall():
                        snapshot=projection_snapshot(hid)
                        projected=project_purchase_order(role="manager",store_id=store,
                                                         header_id=hid,**snapshot)
                        staff_view=project_purchase_order(role="staff",store_id=store,
                                                          header_id=hid,**snapshot)
                        state=projected["status"]
                        seen_states.add(state)
                        self.assertEqual((projected["id"],projected["legacy_po_id"],projected["line_count"]),
                                         (hid,pid,1))
                        self.assertEqual(projected["completed_line_count"],int(state=="Received"))
                        line=projected["lines"][0]
                        self.assertEqual(line["id"],pid)
                        self.assertTrue(line["history_reconciled"])
                        self.assertEqual(line["outstanding"],line["qty"]-line["received"])
                        self.assertEqual(line["ordered_cost"],line["qty"]*line["cost"])
                        self.assertEqual(projected["ordered_cost"],line["ordered_cost"])
                        self.assertEqual(staff_view["status"],state)
                        self.assertEqual(staff_view["lines"][0]["receipt_history"],line["receipt_history"])
                        assert_staff_redacted(staff_view)
                        movement_by_source={m["source"]:m["id"] for m in snapshot["movements"]}
                        for received in line["receipt_history"]:
                            self.assertEqual(received["movement_id"],
                                             movement_by_source.get(f"REC-{received['id']}"))
                        if pid==purchase.json()["id"]:
                            self.assertEqual((state,line["qty"],line["received"],line["outstanding"],
                                              line["rejected_total"],projected["ordered_cost"]),
                                             ("Received",3,3,0,1,1500))
                            self.assertEqual({rr["id"] for rr in line["receipt_history"]},
                                             {rr["id"] for rr in historical_po["receipt_history"]})
                            self.assertTrue(all(rr["movement_id"] is not None for rr in line["receipt_history"]))
                        elif pid==rejected_po.json()["id"]:
                            self.assertEqual((state,line["received"],line["outstanding"],line["rejected_total"],
                                              projected["ordered_cost"]),("Partial",0,2,2,1400))
                            self.assertEqual(len(line["receipt_history"]),1)
                            self.assertIsNone(line["receipt_history"][0]["movement_id"])
                        else:
                            self.assertIn(state,("Draft","Approved"))
                            self.assertEqual((line["qty"],line["received"],line["outstanding"],
                                              projected["ordered_cost"]),(4,0,4,3200))
                            self.assertEqual(line["receipt_history"],[])
                    self.assertEqual(seen_states,{"Draft","Approved","Partial","Received"})
                    self.assertEqual(legacy_snapshot(),before_preview)

                    # Rehearse a real transaction-scoped detail loader against
                    # committed mapped rows with actual manager session identity.
                    # Synthetic staff/foreign users and sessions are disposable.
                    manager_digest=hashlib.sha256(mh["Authorization"][7:].encode()).hexdigest()
                    mapped_headers=owner.execute("""SELECT id FROM agrigrow.po_headers_v2
                        ORDER BY id""").fetchall()
                    first_header=mapped_headers[0][0]
                    args=dict(session_digest=manager_digest,user_id=manager,role="manager",
                              store_id=store,header_id=first_header)
                    staff_digest=secrets.token_hex(32)
                    foreign_digest=secrets.token_hex(32)
                    foreign_store=owner.execute("""INSERT INTO agrigrow.stores(name,location)
                        VALUES('CI isolated loader other','Synthetic') RETURNING id""").fetchone()[0]
                    staff_uid=owner.execute("""INSERT INTO agrigrow.users(name,email,hash,role,store_id)
                        VALUES('Preview staff','preview-staff@test.invalid','synthetic-no-login',
                        'staff',%s) RETURNING id""",(store,)).fetchone()[0]
                    foreign_uid=owner.execute("""INSERT INTO agrigrow.users(name,email,hash,role,store_id)
                        VALUES('Preview foreign','preview-foreign@test.invalid','synthetic-no-login',
                        'manager',%s) RETURNING id""",(foreign_store,)).fetchone()[0]
                    owner.execute("""INSERT INTO agrigrow.sessions(token,user_id,expires)
                        VALUES(%s,%s,'2099-01-01T00:00:00+00:00'),
                        (%s,%s,'2099-01-01T00:00:00+00:00')""",
                        (staff_digest,staff_uid,foreign_digest,foreign_uid))
                    try:
                        staff_args=dict(session_digest=staff_digest,user_id=staff_uid,role="staff",
                                        store_id=store,header_id=first_header)
                        for (hid,) in mapped_headers:
                            snapshot=projection_snapshot(hid)
                            actual=load_preview_purchase_order(owner,**{**args,"header_id":hid})
                            self.assertEqual(actual,project_purchase_order(role="manager",
                                store_id=store,header_id=hid,**snapshot))
                            staff_actual=load_preview_purchase_order(owner,**{**staff_args,"header_id":hid})
                            self.assertEqual(staff_actual,project_purchase_order(role="staff",
                                store_id=store,header_id=hid,**snapshot))
                            assert_staff_redacted(staff_actual)
                        # Exercise the isolated draft writer with a real manager
                        # session and committed disposable sources. These rows
                        # are deliberately removed before legacy API/report gates.
                        from purchasing_v2 import create_preview_purchase_draft, approve_preview_purchase_order
                        draft_supplier=owner.execute("""INSERT INTO agrigrow.suppliers
                            (store_id,name,lead_days) VALUES(%s,'CI v2 draft supplier',1)
                            RETURNING id""",(store,)).fetchone()[0]
                        foreign_draft_supplier=owner.execute("""INSERT INTO agrigrow.suppliers
                            (store_id,name,lead_days) VALUES(%s,'CI v2 foreign supplier',1)
                            RETURNING id""",(foreign_store,)).fetchone()[0]
                        def draft_listing(sid,sku):
                            return owner.execute("""INSERT INTO agrigrow.listings
                                (store_id,sku,name,category,unit,price)
                                VALUES(%s,%s,'CI v2 draft listing','CI preview','bag',100)
                                RETURNING id""",(sid,sku)).fetchone()[0]
                        draft_lid1=draft_listing(store,"CI-V2-DRAFT-1")
                        draft_lid2=draft_listing(store,"CI-V2-DRAFT-2")
                        foreign_draft_lid=draft_listing(foreign_store,"CI-V2-DRAFT-F")
                        draft_args=dict(session_digest=manager_digest,user_id=manager,
                                        role="manager",store_id=store)
                        draft_key="ci-v2-draft-preview-create"
                        fail_key="ci-v2-draft-preview-fail"
                        other_draft_key="ci-v2-draft-preview-other"
                        approval_key="ci-v2-approval-preview"
                        approval_fail_key="ci-v2-approval-preview-fail"
                        draft_payload={"supplier_id":draft_supplier,"eta":"2027-01-01","lines":[
                            {"listing_id":draft_lid1,"qty":2,"cost":100},
                            {"listing_id":draft_lid2,"qty":3,"cost":200}]}
                        def draft_state():
                            return (legacy_snapshot(),
                                    owner.execute("SELECT * FROM agrigrow.po_headers_v2 ORDER BY id").fetchall(),
                                    owner.execute("SELECT * FROM agrigrow.po_header_lines_v2 ORDER BY po_id").fetchall())
                        try:
                            before_draft=draft_state()
                            # Same actor/key/body on independent connections
                            # serializes into one group and one immutable reply.
                            def race_draft(_):
                                with psycopg.connect(TEST_URL,autocommit=True) as connection:
                                    return create_preview_purchase_draft(connection,**draft_args,
                                        key=draft_key,payload=draft_payload)
                            with ThreadPoolExecutor(max_workers=2) as pool:
                                created=list(pool.map(race_draft,range(2)))
                            self.assertEqual(created[0],created[1])
                            draft=created[0]
                            draft_id=draft["id"]
                            self.assertEqual((draft["store_id"],draft["supplier_id"],draft["eta"],
                                draft["legacy_po_id"],draft["created_state"],draft["line_count"],draft["ordered_cost"]),
                                (store,draft_supplier,"2027-01-01",None,"Draft",2,800))
                            self.assertEqual([(line["line_no"],line["listing_id"],line["qty"],line["cost"])
                                              for line in draft["lines"]],
                                             [(1,draft_lid1,2,100),(2,draft_lid2,3,200)])
                            read=load_preview_purchase_order(owner,**draft_args,header_id=draft_id)
                            self.assertEqual((read["status"],read["line_count"],read["ordered_cost"]),
                                             ("Draft",2,800))
                            self.assertEqual([line["id"] for line in draft["lines"]],
                                             [line["id"] for line in read["lines"]])
                            assert_staff_redacted(load_preview_purchase_order(owner,
                                **{**staff_args,"header_id":draft_id}))
                            after_draft=draft_state()
                            self.assertEqual(len(after_draft[1]),len(before_draft[1])+1)
                            self.assertEqual(len(after_draft[2]),len(before_draft[2])+2)
                            self.assertEqual(len(after_draft[0]["pos"]),len(before_draft[0]["pos"])+2)
                            self.assertEqual(len(after_draft[0]["audit"]),len(before_draft[0]["audit"])+1)
                            self.assertEqual(len(after_draft[0]["idempotency"]),len(before_draft[0]["idempotency"])+1)
                            for table in ("receipts","movements","listings"):
                                self.assertEqual(after_draft[0][table],before_draft[0][table])
                            self.assertEqual(create_preview_purchase_draft(owner,**draft_args,
                                key=draft_key,payload=draft_payload),draft)
                            # Historical creation acknowledgement must not lie
                            # about current status or reinsert lines after
                            # the synthetic group advances.
                            owner.execute("""UPDATE agrigrow.pos SET status='Approved'
                                WHERE id IN (SELECT po_id FROM agrigrow.po_header_lines_v2
                                             WHERE header_id=%s)""",(draft_id,))
                            try:
                                self.assertEqual(load_preview_purchase_order(owner,**draft_args,
                                    header_id=draft_id)["status"],"Approved")
                                self.assertEqual(create_preview_purchase_draft(owner,**draft_args,
                                    key=draft_key,payload=draft_payload),draft)
                            finally:
                                owner.execute("""UPDATE agrigrow.pos SET status='Draft'
                                    WHERE id IN (SELECT po_id FROM agrigrow.po_header_lines_v2
                                                 WHERE header_id=%s)""",(draft_id,))
                            self.assertEqual(draft_state(),after_draft)
                            # Do not return an inconsistent cached receipt, even
                            # if its key and fingerprint match the request.
                            stored=owner.execute("""SELECT response FROM agrigrow.idempotency
                                WHERE user_id=%s AND operation='po-v2-create-preview' AND key=%s""",
                                (manager,draft_key)).fetchone()[0]
                            import json
                            for corrupt in ('invalid-json',json.dumps({**draft,"ordered_cost":801})):
                                owner.execute("""UPDATE agrigrow.idempotency SET response=%s
                                    WHERE user_id=%s AND operation='po-v2-create-preview' AND key=%s""",
                                    (corrupt,manager,draft_key))
                                try:
                                    with self.assertRaises(ProjectionError):
                                        create_preview_purchase_draft(owner,**draft_args,
                                            key=draft_key,payload=draft_payload)
                                finally:
                                    owner.execute("""UPDATE agrigrow.idempotency SET response=%s
                                        WHERE user_id=%s AND operation='po-v2-create-preview' AND key=%s""",
                                        (stored,manager,draft_key))
                            self.assertEqual(draft_state(),after_draft)
                            wrong_inputs=(
                                ({**draft_args,"role":"staff"},draft_payload,fail_key),
                                ({"session_digest":staff_digest,"user_id":staff_uid,"role":"staff",
                                  "store_id":store},draft_payload,fail_key),
                                ({"session_digest":staff_digest,"user_id":staff_uid,"role":"manager",
                                  "store_id":store},draft_payload,fail_key),
                                ({**draft_args,"store_id":foreign_store},draft_payload,fail_key),
                                ({"session_digest":foreign_digest,"user_id":foreign_uid,"role":"manager",
                                  "store_id":foreign_store},draft_payload,fail_key),
                                ({**draft_args,"session_digest":secrets.token_hex(32)},draft_payload,fail_key),
                                (draft_args,{**draft_payload,"supplier_id":foreign_draft_supplier},fail_key),
                                (draft_args,{**draft_payload,"lines":[draft_payload["lines"][0],
                                  {"listing_id":foreign_draft_lid,"qty":3,"cost":200}]},fail_key),
                                (draft_args,{**draft_payload,"eta":"2027-01-02"},draft_key),
                                (draft_args,{**draft_payload,"lines":[{**draft_payload["lines"][0],"qty":3},
                                  draft_payload["lines"][1]]},draft_key),
                            )
                            for candidate,body,key_value in wrong_inputs:
                                with self.assertRaises(ProjectionError):
                                    create_preview_purchase_draft(owner,**candidate,key=key_value,payload=body)
                                self.assertEqual(draft_state(),after_draft)
                            # Inactive source is forbidden for fresh creates,
                            # but immutable exact replay survives deactivation.
                            owner.execute("UPDATE agrigrow.listings SET active=0 WHERE id=%s",(draft_lid2,))
                            try:
                                inactive_state=draft_state()
                                with self.assertRaises(ProjectionError):
                                    create_preview_purchase_draft(owner,**draft_args,
                                        key=fail_key,payload=draft_payload)
                                self.assertEqual(create_preview_purchase_draft(owner,**draft_args,
                                    key=draft_key,payload=draft_payload),draft)
                                self.assertEqual(draft_state(),inactive_state)
                            finally:
                                owner.execute("UPDATE agrigrow.listings SET active=1 WHERE id=%s",(draft_lid2,))
                            self.assertEqual(draft_state(),after_draft)
                            with psycopg.connect(runtime,autocommit=True) as restricted:
                                with self.assertRaises(ProjectionError):
                                    create_preview_purchase_draft(restricted,**draft_args,
                                        key=fail_key,payload=draft_payload)
                            self.assertEqual(draft_state(),after_draft)
                            with owner.transaction():
                                with self.assertRaises(ProjectionError):
                                    create_preview_purchase_draft(owner,**draft_args,
                                        key=fail_key,payload=draft_payload)
                            with patch.dict(os.environ,{"AGRIGROW_ENV":"development"}):
                                with self.assertRaises(ProjectionError):
                                    create_preview_purchase_draft(owner,**draft_args,
                                        key=fail_key,payload=draft_payload)
                            with psycopg.connect(make_conninfo(TEST_URL,dbname="postgres"),
                                                 autocommit=True) as wrong_db:
                                with self.assertRaises(ProjectionError):
                                    create_preview_purchase_draft(wrong_db,**draft_args,
                                        key=fail_key,payload=draft_payload)
                            self.assertEqual(draft_state(),after_draft)
                            # Inject a disposable SQL constraint that rejects
                            # the second line only, after otherwise valid input.
                            # All header/line/audit/key writes must roll back.
                            owner.execute("""ALTER TABLE agrigrow.pos ADD CONSTRAINT
                                ci_v2_preview_draft_fault CHECK (qty <> 7777)""")
                            try:
                                fault_payload={**draft_payload,"lines":[draft_payload["lines"][0],
                                    {**draft_payload["lines"][1],"qty":7777}]}
                                with self.assertRaises(ProjectionError):
                                    create_preview_purchase_draft(owner,**draft_args,
                                        key=fail_key,payload=fault_payload)
                                self.assertEqual(draft_state(),after_draft)
                            finally:
                                owner.execute("ALTER TABLE agrigrow.pos DROP CONSTRAINT ci_v2_preview_draft_fault")

                            # Approve only newly created grouped drafts; require
                            # a complete scoped snapshot and fresh manager session.
                            line_ids=[line["id"] for line in draft["lines"]]
                            second=create_preview_purchase_draft(owner,**draft_args,
                                key=other_draft_key,payload=draft_payload)
                            before_approval=draft_state()

                            def approve(candidate=draft_args,hid=draft_id,key=approval_key):
                                return approve_preview_purchase_order(owner,**candidate,
                                    header_id=hid,key=key)

                            legacy_draft_header=owner.execute("""SELECT h.id FROM agrigrow.po_headers_v2 h
                                JOIN agrigrow.pos p ON h.legacy_po_id=p.id
                                WHERE p.status='Draft'""").fetchone()[0]
                            for candidate,hid,key_value in (
                                (draft_args,legacy_draft_header,approval_fail_key),
                                (draft_args,2_147_483_647,approval_fail_key),
                                ({**draft_args,"role":"staff"},draft_id,approval_fail_key),
                                ({"session_digest":staff_digest,"user_id":staff_uid,"role":"staff",
                                  "store_id":store},draft_id,approval_fail_key),
                                ({"session_digest":staff_digest,"user_id":staff_uid,"role":"manager",
                                  "store_id":store},draft_id,approval_fail_key),
                                ({"session_digest":foreign_digest,"user_id":foreign_uid,"role":"manager",
                                  "store_id":foreign_store},draft_id,approval_fail_key),
                                ({**draft_args,"session_digest":secrets.token_hex(32)},draft_id,approval_fail_key),
                                (draft_args,draft_id," "),
                            ):
                                with self.assertRaises(ProjectionError):
                                    approve(candidate,hid,key_value)
                                self.assertEqual(draft_state(),before_approval)

                            # A mixed Draft/Approved group must not be silently
                            # repaired or receive a successful approval key.
                            owner.execute("UPDATE agrigrow.pos SET status='Approved' WHERE id=%s",
                                          (line_ids[1],))
                            try:
                                mixed=draft_state()
                                with self.assertRaises(ProjectionError):
                                    approve(key=approval_fail_key)
                                self.assertEqual(draft_state(),mixed)
                            finally:
                                owner.execute("UPDATE agrigrow.pos SET status='Draft' WHERE id=%s",
                                              (line_ids[1],))
                            self.assertEqual(draft_state(),before_approval)

                            # Inject a disposable SQL fault on the second line
                            # only and verify the entire approval rolls back.
                            owner.execute(sql.SQL("""ALTER TABLE agrigrow.pos ADD CONSTRAINT
                                ci_v2_preview_approval_fault CHECK (id <> {} OR status <> 'Approved')"""
                                ).format(sql.Literal(line_ids[1])))
                            try:
                                with self.assertRaises(ProjectionError):
                                    approve(key=approval_key)
                                self.assertEqual(draft_state(),before_approval)
                            finally:
                                owner.execute("ALTER TABLE agrigrow.pos DROP CONSTRAINT ci_v2_preview_approval_fault")

                            # Two independent requests with the same actor/key
                            # serialize into one complete approval and one reply.
                            def race_approval(_):
                                with psycopg.connect(TEST_URL,autocommit=True) as connection:
                                    return approve_preview_purchase_order(connection,**draft_args,
                                        header_id=draft_id,key=approval_key)
                            with ThreadPoolExecutor(max_workers=2) as pool:
                                approvals=list(pool.map(race_approval,range(2)))
                            ack={"id":draft_id,"store_id":store,"approved_state":"Approved",
                                 "line_ids":line_ids}
                            self.assertEqual(approvals,[ack,ack])
                            after_approval=draft_state()
                            self.assertEqual(after_approval[1:],before_approval[1:])
                            for table in ("receipts","movements","listings"):
                                self.assertEqual(after_approval[0][table],before_approval[0][table])
                            expected_pos=[row[:7]+("Approved",)+row[8:] if row[0] in line_ids else row
                                          for row in before_approval[0]["pos"]]
                            self.assertEqual(after_approval[0]["pos"],expected_pos)
                            self.assertEqual(len(after_approval[0]["audit"]),len(before_approval[0]["audit"])+1)
                            self.assertEqual(len(after_approval[0]["idempotency"]),
                                             len(before_approval[0]["idempotency"])+1)
                            self.assertEqual(owner.execute("""SELECT store_id,entity,ref,action
                                FROM agrigrow.audit WHERE entity='PO V2 Preview' AND ref=%s
                                AND action='Approved'""",(draft_id,)).fetchall(),
                                [(store,"PO V2 Preview",draft_id,"Approved")])
                            read=load_preview_purchase_order(owner,**draft_args,header_id=draft_id)
                            self.assertEqual(read["status"],"Approved")
                            self.assertEqual([line["status"] for line in read["lines"]],["Approved","Approved"])
                            assert_staff_redacted(load_preview_purchase_order(owner,
                                **{**staff_args,"header_id":draft_id}))
                            self.assertEqual(approve(),ack)
                            self.assertEqual(create_preview_purchase_draft(owner,**draft_args,
                                key=draft_key,payload=draft_payload),draft)

                            # An approval key cannot touch another valid draft
                            # or authorize a second approval of the same group.
                            with self.assertRaises(ProjectionError):
                                approve(hid=second["id"])
                            with self.assertRaises(ProjectionError):
                                approve(key=approval_fail_key)
                            with psycopg.connect(runtime,autocommit=True) as restricted:
                                with self.assertRaises(ProjectionError):
                                    approve_preview_purchase_order(restricted,**draft_args,
                                        header_id=draft_id,key=approval_key)
                            self.assertEqual(draft_state(),after_approval)

                            # Even an exact cached approval must check the live
                            # session and immutable order membership/identity.
                            owner.execute("UPDATE agrigrow.users SET active=0 WHERE id=%s",(manager,))
                            try:
                                with self.assertRaises(ProjectionError):
                                    approve()
                                self.assertEqual(draft_state(),after_approval)
                            finally:
                                owner.execute("UPDATE agrigrow.users SET active=1 WHERE id=%s",(manager,))
                            owner.execute("UPDATE agrigrow.pos SET cost=101 WHERE id=%s",(line_ids[0],))
                            try:
                                changed_identity=draft_state()
                                with self.assertRaises(ProjectionError):
                                    approve()
                                self.assertEqual(draft_state(),changed_identity)
                            finally:
                                owner.execute("UPDATE agrigrow.pos SET cost=100 WHERE id=%s",(line_ids[0],))
                            stored=owner.execute("""SELECT response FROM agrigrow.idempotency
                                WHERE user_id=%s AND operation='po-v2-approve-preview' AND key=%s""",
                                (manager,approval_key)).fetchone()[0]
                            self.assertEqual(json.loads(stored),ack)
                            for corrupt in ('invalid-json',json.dumps({**ack,"line_ids":list(reversed(line_ids))})):
                                owner.execute("""UPDATE agrigrow.idempotency SET response=%s
                                    WHERE user_id=%s AND operation='po-v2-approve-preview' AND key=%s""",
                                    (corrupt,manager,approval_key))
                                try:
                                    corrupted=draft_state()
                                    with self.assertRaises(ProjectionError):
                                        approve()
                                    self.assertEqual(draft_state(),corrupted)
                                finally:
                                    owner.execute("""UPDATE agrigrow.idempotency SET response=%s
                                        WHERE user_id=%s AND operation='po-v2-approve-preview' AND key=%s""",
                                        (stored,manager,approval_key))
                            self.assertEqual(draft_state(),after_approval)

                            # Rehearse progression after approval using a
                            # synthetic rejected-only receipt (no stock movement).
                            # Same-key recovery reports the historical approval,
                            # not a false claim about current fulfillment.
                            rid=owner.execute("""INSERT INTO agrigrow.receipts
                                (po_id,accepted,rejected,reason,created)
                                VALUES(%s,0,1,'CI synthetic rejection',%s) RETURNING id""",
                                (line_ids[0],app.now())).fetchone()[0]
                            try:
                                owner.execute("UPDATE agrigrow.pos SET status='Partial' WHERE id=%s",
                                              (line_ids[0],))
                                progressed=draft_state()
                                self.assertEqual(load_preview_purchase_order(owner,**draft_args,
                                    header_id=draft_id)["status"],"Partial")
                                self.assertEqual(approve(),ack)
                                with self.assertRaises(ProjectionError):
                                    approve(key=approval_fail_key)
                                self.assertEqual(draft_state(),progressed)
                            finally:
                                owner.execute("DELETE FROM agrigrow.receipts WHERE id=%s",(rid,))
                                owner.execute("UPDATE agrigrow.pos SET status='Approved' WHERE id=%s",
                                              (line_ids[0],))
                            self.assertEqual(draft_state(),after_approval)
                        finally:
                            # Only disposable synthetic rows/keys, never the
                            # legacy preview rows or a production database.
                            owner.execute("""DELETE FROM agrigrow.audit
                                WHERE entity='PO V2 Preview' AND ref IN
                                (SELECT id FROM agrigrow.po_headers_v2 WHERE supplier_id=%s)""",(draft_supplier,))
                            owner.execute("""DELETE FROM agrigrow.idempotency WHERE user_id=%s
                                AND operation='po-v2-create-preview' AND key IN (%s,%s,%s)""",
                                (manager,draft_key,fail_key,other_draft_key))
                            owner.execute("""DELETE FROM agrigrow.idempotency WHERE user_id IN (%s,%s,%s)
                                AND operation='po-v2-approve-preview' AND key IN (%s,%s)""",
                                (manager,staff_uid,foreign_uid,approval_key,approval_fail_key))
                            owner.execute("DELETE FROM agrigrow.po_header_lines_v2 WHERE supplier_id=%s",(draft_supplier,))
                            owner.execute("DELETE FROM agrigrow.po_headers_v2 WHERE supplier_id=%s",(draft_supplier,))
                            owner.execute("DELETE FROM agrigrow.pos WHERE supplier_id=%s",(draft_supplier,))
                            owner.execute("DELETE FROM agrigrow.listings WHERE id IN (%s,%s,%s)",
                                (draft_lid1,draft_lid2,foreign_draft_lid))
                            owner.execute("DELETE FROM agrigrow.suppliers WHERE id IN (%s,%s)",
                                (draft_supplier,foreign_draft_supplier))
                        self.assertEqual(legacy_snapshot(),before_preview)
                        # Valid active session for another store cannot read this
                        # otherwise valid, existing header. Reject stale identity
                        # even when caller presents a valid digest.
                        invalid_cases=(
                            {**args,"header_id":2_147_483_647},
                            {**args,"store_id":foreign_store},
                            {**args,"user_id":staff_uid},
                            {**args,"role":"staff"},
                            {**args,"role":"farmer"},
                            {**args,"role":"admin"},
                            {**args,"session_digest":secrets.token_hex(32)},
                            {**args,"session_digest":foreign_digest,"user_id":foreign_uid,
                             "store_id":foreign_store},
                        )
                        for invalid in invalid_cases:
                            with self.assertRaises(ProjectionError):
                                load_preview_purchase_order(owner,**invalid)
                            self.assertEqual(load_preview_purchase_order(owner,**args)["id"],first_header)
                        # Rejected-only receipts must have no movement; an
                        # unexpected source match must not be silently filtered.
                        rejection_header=owner.execute("""SELECT id FROM agrigrow.po_headers_v2
                            WHERE legacy_po_id=%s""",(rejected_po.json()["id"],)).fetchone()[0]
                        rejected_source=f"REC-{rejection.json()['receipt_id']}"
                        extra_movement=owner.execute("""INSERT INTO agrigrow.movements
                            (listing_id,delta,kind,source,actor,reason,created)
                            VALUES(%s,1,'Adjustment',%s,'CI','Synthetic collision',%s)
                            RETURNING id""",(listing,rejected_source,app.now())).fetchone()[0]
                        try:
                            with self.assertRaises(ProjectionError):
                                load_preview_purchase_order(owner,**{**args,"header_id":rejection_header})
                        finally:
                            owner.execute("DELETE FROM agrigrow.movements WHERE id=%s",(extra_movement,))
                        self.assertEqual(load_preview_purchase_order(owner,**{**args,
                            "header_id":rejection_header})["status"],"Partial")
                        # Test active session, current role and current store
                        # revalidation without touching the real manager session.
                        owner.execute("UPDATE agrigrow.users SET role='manager' WHERE id=%s",(staff_uid,))
                        with self.assertRaises(ProjectionError):
                            load_preview_purchase_order(owner,**staff_args)
                        owner.execute("UPDATE agrigrow.users SET role='staff',active=0 WHERE id=%s",(staff_uid,))
                        with self.assertRaises(ProjectionError):
                            load_preview_purchase_order(owner,**staff_args)
                        owner.execute("UPDATE agrigrow.users SET active=1 WHERE id=%s",(staff_uid,))
                        owner.execute("UPDATE agrigrow.users SET store_id=%s WHERE id=%s",(foreign_store,staff_uid))
                        with self.assertRaises(ProjectionError):
                            load_preview_purchase_order(owner,**staff_args)
                        owner.execute("UPDATE agrigrow.users SET store_id=%s WHERE id=%s",(store,staff_uid))
                        owner.execute("UPDATE agrigrow.stores SET active=0 WHERE id=%s",(store,))
                        try:
                            with self.assertRaises(ProjectionError):
                                load_preview_purchase_order(owner,**staff_args)
                        finally:
                            owner.execute("UPDATE agrigrow.stores SET active=1 WHERE id=%s",(store,))
                        self.assertEqual(load_preview_purchase_order(owner,**staff_args)["id"],first_header)
                        owner.execute("UPDATE agrigrow.sessions SET expires='2000-01-01T00:00:00+00:00' WHERE token=%s",(staff_digest,))
                        with self.assertRaises(ProjectionError):
                            load_preview_purchase_order(owner,**staff_args)
                        owner.execute("DELETE FROM agrigrow.sessions WHERE token=%s",(staff_digest,))
                        with self.assertRaises(ProjectionError):
                            load_preview_purchase_order(owner,**staff_args)
                        # The loader owns its snapshot: no execution inside
                        # a caller-owned transaction or outside disposable CI.
                        with owner.transaction():
                            with self.assertRaises(ProjectionError):
                                load_preview_purchase_order(owner,**args)
                        with patch.dict(os.environ,{"AGRIGROW_ENV":"development"}):
                            with self.assertRaises(ProjectionError):
                                load_preview_purchase_order(owner,**args)
                        with psycopg.connect(make_conninfo(TEST_URL,dbname="postgres"),
                                             autocommit=True) as wrong_db:
                            with self.assertRaises(ProjectionError):
                                load_preview_purchase_order(wrong_db,**args)
                        # Existing runtime has authorized v1 reads but no
                        # preview table access; loader must not expand grants.
                        with psycopg.connect(runtime,autocommit=True) as restricted:
                            with self.assertRaises(ProjectionError):
                                load_preview_purchase_order(restricted,**args)
                    finally:
                        owner.execute("DELETE FROM agrigrow.sessions WHERE user_id IN (%s,%s)",(staff_uid,foreign_uid))
                        owner.execute("DELETE FROM agrigrow.users WHERE id IN (%s,%s)",(staff_uid,foreign_uid))
                        owner.execute("DELETE FROM agrigrow.stores WHERE id=%s",(foreign_store,))
                    self.assertEqual(legacy_snapshot(),before_preview)

                    # Owner-only synthetic future grouped-order shape; roll
                    # back all fixtures so the ongoing legacy API suite is
                    # unaffected. No application writes to preview tables.
                    with owner.transaction(force_rollback=True):
                        second_store=owner.execute("INSERT INTO agrigrow.stores(name,location) VALUES('CI preview other','Synthetic') RETURNING id").fetchone()[0]
                        def new_supplier(sid):
                            return owner.execute("INSERT INTO agrigrow.suppliers(store_id,name,lead_days) VALUES(%s,'CI preview',1) RETURNING id",(sid,)).fetchone()[0]
                        other_supplier=new_supplier(store)
                        foreign_supplier=new_supplier(second_store)
                        def new_listing(sid,sku):
                            return owner.execute("""INSERT INTO agrigrow.listings(store_id,sku,name,category,unit,price)
                                VALUES(%s,%s,'CI preview','CI preview','bag',100) RETURNING id""",(sid,sku)).fetchone()[0]
                        first_lid=new_listing(store,"CI-PV-1")
                        second_lid=new_listing(store,"CI-PV-2")
                        foreign_lid=new_listing(second_store,"CI-PV-3")
                        def new_line(sid,sup,lid):
                            return owner.execute("""INSERT INTO agrigrow.pos(store_id,supplier_id,listing_id,qty,cost,eta,created)
                                VALUES(%s,%s,%s,2,100,'2027-01-01','2027-01-01T00:00:00+00:00') RETURNING id""",(sid,sup,lid)).fetchone()[0]
                        def new_header(sid,sup):
                            return owner.execute("""INSERT INTO agrigrow.po_headers_v2(store_id,supplier_id,eta,created)
                                VALUES(%s,%s,'2027-01-01','2027-01-01T00:00:00+00:00') RETURNING id""",(sid,sup)).fetchone()[0]
                        grouped_header=new_header(store,supplier_id)
                        other_header=new_header(store,other_supplier)
                        first_line=new_line(store,supplier_id,first_lid)
                        second_line=new_line(store,supplier_id,second_lid)
                        foreign_line=new_line(second_store,foreign_supplier,foreign_lid)
                        duplicate_listing=new_line(store,supplier_id,first_lid)
                        third_lid=new_listing(store,"CI-PV-4")
                        third_line=new_line(store,supplier_id,third_lid)
                        def link(hid,pid,sid,sup,lid,num):
                            owner.execute("""INSERT INTO agrigrow.po_header_lines_v2(header_id,po_id,store_id,supplier_id,listing_id,line_no)
                                VALUES(%s,%s,%s,%s,%s,%s)""",(hid,pid,sid,sup,lid,num))
                        link(grouped_header,first_line,store,supplier_id,first_lid,1)
                        link(grouped_header,second_line,store,supplier_id,second_lid,2)
                        self.assertEqual(owner.execute("""SELECT po_id,line_no FROM agrigrow.po_header_lines_v2
                            WHERE header_id=%s ORDER BY line_no""",(grouped_header,)).fetchall(),[(first_line,1),(second_line,2)])
                        grouped_snapshot=projection_snapshot(grouped_header)
                        grouped=project_purchase_order(role="manager",store_id=store,
                                                       header_id=grouped_header,**grouped_snapshot)
                        self.assertEqual((grouped["id"],grouped["legacy_po_id"],grouped["status"],
                                          grouped["line_count"],grouped["completed_line_count"],
                                          grouped["ordered_cost"]),
                                         (grouped_header,None,"Draft",2,0,400))
                        self.assertEqual([(line["id"],line["line_no"],line["qty"],line["ordered_cost"])
                                          for line in grouped["lines"]],
                                         [(first_line,1,2,200),(second_line,2,2,200)])
                        assert_staff_redacted(project_purchase_order(role="staff",store_id=store,
                                                                    header_id=grouped_header,**grouped_snapshot))
                        with self.assertRaises(ProjectionError):
                            project_purchase_order(role="manager",store_id=second_store,
                                                   header_id=grouped_header,**grouped_snapshot)
                        with self.assertRaises(ProjectionError):
                            project_purchase_order(role="farmer",store_id=store,
                                                   header_id=grouped_header,**grouped_snapshot)
                        missing_line={**grouped_snapshot,"lines":grouped_snapshot["lines"][:-1]}
                        with self.assertRaises(ProjectionError):
                            project_purchase_order(role="manager",store_id=store,
                                                   header_id=grouped_header,**missing_line)
                        mixed_state={**grouped_snapshot,"lines":[{**grouped_snapshot["lines"][0],"status":"Approved"},
                                                                 grouped_snapshot["lines"][1]]}
                        with self.assertRaises(ProjectionError):
                            project_purchase_order(role="manager",store_id=store,
                                                   header_id=grouped_header,**mixed_state)
                        for args in (
                            (grouped_header,foreign_line,second_store,foreign_supplier,foreign_lid,3),
                            (other_header,first_line,store,supplier_id,first_lid,1),
                            (grouped_header,duplicate_listing,store,supplier_id,second_lid,3),
                            (grouped_header,duplicate_listing,store,supplier_id,first_lid,3),
                            (grouped_header,first_line,store,supplier_id,first_lid,3),
                            (grouped_header,third_line,store,supplier_id,third_lid,2),
                            (grouped_header,third_line,store,supplier_id,third_lid,0),
                        ):
                            with self.assertRaises(psycopg.IntegrityError), owner.transaction():
                                link(*args)
                    self.assertEqual(legacy_snapshot(),before_preview)
                # Legacy API remains single-line and usable after owner-only
                # metadata preview: unchanged read/replay and a fresh receipt.
                self.assertEqual(unchanged_report(),report_before_preview)
                self.assertEqual(client.get(po_path,headers=mh).json(),historical_po)
                self.assertEqual(client.post(po_path+"/receipts",headers=h,json=receipt).json(),r.json())
                after_preview=client.post(rejected_path+"/receipts",headers={**mh,"Idempotency-Key":"ci-after-preview"},json={"accepted":1})
                self.assertEqual(after_preview.status_code,200,after_preview.text)
                self.assertEqual((after_preview.json()["received"],after_preview.json()["status"]),(1,"Partial"))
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
                # Exact platform store scope under the existing restricted runtime
                # credentials. Use two separate fixture stores; one is inactive,
                # but its historical metrics and active listings remain reportable.
                report_day="2041-04-03"
                report_time=report_day+"T09:00:00+00:00"
                report_category="CI scoped reports"
                report_stores=[]
                report_listings=[]
                with transaction(app.DB,True) as db:
                    app.insert_id(db,"INSERT INTO users(name,email,hash,role) VALUES(?,?,?,?)",
                                  ("CI Report Admin","ci-report-admin@test.invalid",app.password("CI-report-admin-test-password"),"admin"))
                    for idx,(active,qty,price,returned,stock,ordered,received,status) in enumerate((
                        (0,3,100,1,2,4,2,"Partial"),
                        (1,4,200,0,8,7,0,"Approved"),
                    )):
                        sid=app.insert_id(db,"INSERT INTO stores(name,location,active) VALUES(?,?,?)",
                                          (f"CI report store {idx}","Synthetic",active))
                        lid=app.insert_id(db,"INSERT INTO listings(store_id,sku,name,category,unit,price,on_hand,threshold) VALUES(?,?,?,?,?,?,?,?)",
                                          (sid,"CI-RPT","CI report listing",report_category,"bag",price,stock,3))
                        sup=app.insert_id(db,"INSERT INTO suppliers(store_id,name,contact,lead_days) VALUES(?,?,?,?)",
                                          (sid,"CI report supplier","",2))
                        db.execute("INSERT INTO pos(store_id,supplier_id,listing_id,qty,cost,received,status,eta,created) VALUES(?,?,?,?,?,?,?,?,?)",
                                   (sid,sup,lid,ordered,100,received,status,report_day,report_time))
                        oid=app.insert_id(db,"INSERT INTO orders(store_id,farmer_id,status,fulfillment,payment_method,contact,total,created,updated,completed_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
                                          (sid,farmer,"Completed","Pickup","Cash","Synthetic",qty*price,report_time,report_time,report_time))
                        db.execute("INSERT INTO order_lines(order_id,listing_id,name,sku,unit,qty,price,returned) VALUES(?,?,?,?,?,?,?,?)",
                                   (oid,lid,"CI report listing","CI-RPT","bag",qty,price,returned))
                        report_stores.append(sid)
                        report_listings.append(lid)
                    hidden=app.insert_id(db,"INSERT INTO listings(store_id,sku,name,category,unit,price,active) VALUES(?,?,?,?,?,?,0)",
                                         (report_stores[0],"CI-RPT-Z","Inactive listing",report_category,"bag",125))
                    oid=app.insert_id(db,"INSERT INTO orders(store_id,farmer_id,status,fulfillment,payment_method,contact,total,created,updated,completed_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
                                      (report_stores[0],farmer,"Completed","Pickup","Cash","Synthetic",250,report_time,report_time,report_time))
                    db.execute("INSERT INTO order_lines(order_id,listing_id,name,sku,unit,qty,price) VALUES(?,?,?,?,?,?,?)",
                               (oid,hidden,"Inactive listing","CI-RPT-Z","bag",2,125))
                    # The prior test intentionally disabled the manager's store and
                    # revoked sessions. Re-enable only the disposable fixture to
                    # exercise forbidden explicit filters with an active manager.
                    db.execute("UPDATE stores SET active=1 WHERE id=?",(store,))
                ah=auth("ci-report-admin@test.invalid","CI-report-admin-test-password")
                active_mh=auth("ci-manager@test.invalid","CI-manager-test-password")
                filters={"start":report_day,"end":report_day,"category":report_category}
                for idx,(sid,sales,units,order_count,ordered,received,low,status) in enumerate((
                    (report_stores[0],450,4,2,4,2,1,"Partial"),
                    (report_stores[1],800,4,1,7,0,0,"Approved"),
                )):
                    selected={**filters,"store_id":sid}
                    response=client.get("/api/v1/reports",headers=ah,params=selected)
                    self.assertEqual(response.status_code,200,response.text)
                    report=response.json()
                    self.assertEqual((report["store_id"],report["sales"],report["low_stock"]),(sid,sales,low))
                    self.assertEqual(report["trend"],[{"date":report_day,"sales":sales,"units":units}])
                    self.assertEqual(report["orders"],[{"status":"Completed","count":order_count}])
                    self.assertEqual(report["procurement"],[{"status":status,"count":1,"ordered":ordered,"received":received}])
                    self.assertEqual([x["id"] for x in report["inventory"]],[report_listings[idx]])
                    csv_response=client.get("/api/v1/reports/export",headers=ah,params=selected)
                    self.assertEqual(csv_response.status_code,200,csv_response.text)
                    self.assertEqual(csv_response.text.strip().splitlines(),
                                     ["Date,Net sales PHP,Units",f"{report_day},{sales/100:.2f},{units}"])
                aggregated=client.get("/api/v1/reports",headers=ah,params=filters).json()
                self.assertEqual((aggregated["store_id"],aggregated["sales"],aggregated["low_stock"]),(None,1250,1))
                self.assertEqual(aggregated["trend"],[{"date":report_day,"sales":1250,"units":8}])
                self.assertEqual(aggregated["orders"],[{"status":"Completed","count":3}])
                self.assertEqual({x["id"] for x in aggregated["inventory"]},set(report_listings))
                self.assertEqual(sum(x["ordered"] for x in aggregated["procurement"]),11)
                self.assertEqual(sum(x["received"] for x in aggregated["procurement"]),2)
                self.assertEqual(client.get("/api/v1/reports/export",headers=ah,params=filters).text.strip().splitlines(),
                                 ["Date,Net sales PHP,Units",f"{report_day},12.50,8"])
                self.assertIsNone(client.get("/api/v1/reports",headers=active_mh).json()["store_id"])
                for endpoint in ("/api/v1/reports","/api/v1/reports/export"):
                    for sid in (store,report_stores[0]):
                        self.assertEqual(client.get(endpoint,headers=active_mh,params={"store_id":sid}).status_code,403)
                        self.assertEqual(client.get(endpoint,headers=fh,params={"store_id":sid}).status_code,403)
                    self.assertEqual(client.get(endpoint,headers=ah,params={"store_id":999999}).status_code,404)
                    for invalid in ("","0","-1","+1","01"," 1","1 ","１","1.5","1 OR 1=1","a",str(2**31),str(2**63)):
                        self.assertEqual(client.get(endpoint,headers=ah,params={"store_id":invalid}).status_code,422)
                    self.assertEqual(client.get(endpoint,headers=ah,params=[("store_id",report_stores[0]),("store_id",report_stores[1])]).status_code,422)
                # Movement reporting uses the same authorized read-only scope
                # under the restricted runtime role, including inactive history.
                movement_category="CI stock movement report"
                movement_day="2042-05-02"
                early,late=movement_day+"T00:00:00+00:00",movement_day+"T23:59:59+00:00"
                previous,next_day="2042-05-01T23:59:59+00:00","2042-05-03T00:00:00+00:00"
                marker="private CI movement fixture marker"
                formula_category,formula_unit="=CI formula","@CI unit"
                with transaction(app.DB,True) as db:
                    app.insert_id(db,"INSERT INTO users(name,email,hash,role,store_id) VALUES(?,?,?,?,?)",
                                  ("CI Movement Manager","ci-movement-manager@test.invalid",
                                   app.password("CI-movement-manager-test-password"),"manager",report_stores[1]))
                    app.insert_id(db,"INSERT INTO users(name,email,hash,role,store_id) VALUES(?,?,?,?,?)",
                                  ("CI Movement Staff","ci-movement-staff@test.invalid",
                                   app.password("CI-movement-staff-test-password"),"staff",store))

                    def move_listing(sid,sku,unit,active,events,category=movement_category):
                        lid=app.insert_id(db,"INSERT INTO listings(store_id,sku,name,category,unit,price,on_hand,active) VALUES(?,?,?,?,?,?,?,?)",
                                          (sid,sku,"CI movement listing",category,unit,100,
                                           sum(delta for _,delta,_ in events),active))
                        for kind,delta,timestamp in events:
                            db.execute("INSERT INTO movements(listing_id,delta,kind,source,actor,reason,created) VALUES(?,?,?,?,?,?,?)",
                                       (lid,delta,kind,marker,marker,marker,timestamp))

                    move_listing(store,"CI-MOVE-BAG-1","bag",1,[
                        ("Opening",100,previous),("Adjustment",5,early),("Adjustment",-3,late),
                        ("Receipt",4,early),("Issue",-2,late),("Return",1,early),("Opening",101,next_day)])
                    move_listing(report_stores[1],"CI-MOVE-BAG-2","bag",0,[
                        ("Opening",20,previous),("Adjustment",7,early),("Adjustment",-4,late),("Issue",-5,late)])
                    move_listing(report_stores[1],"CI-MOVE-PACK-2","pack",1,[
                        ("Receipt",11,early),("Issue",-2,late)])
                    move_listing(report_stores[0],"CI-MOVE-HIST","bag",1,[("Opening",9,early)])
                    move_listing(store,"CI-MOVE-FORMULA",formula_unit,0,[("Receipt",3,early)],formula_category)
                mh2=auth("ci-movement-manager@test.invalid","CI-movement-manager-test-password")
                sh=auth("ci-movement-staff@test.invalid","CI-movement-staff-test-password")

                def group(unit,kind,count,inbound,outbound,category=movement_category):
                    return dict(category=category,unit=unit,kind=kind,count=count,
                                inbound=inbound,outbound=outbound,net=inbound-outbound)

                store1=[group("bag","Adjustment",2,5,3),group("bag","Issue",1,0,2),
                        group("bag","Receipt",1,4,0),group("bag","Return",1,1,0)]
                store2=[group("bag","Adjustment",2,7,4),group("bag","Issue",1,0,5),
                        group("pack","Issue",1,0,2),group("pack","Receipt",1,11,0)]
                historical=[group("bag","Opening",1,9,0)]
                all_stores=[group("bag","Adjustment",4,12,7),group("bag","Issue",2,0,7),
                            group("bag","Opening",1,9,0),group("bag","Receipt",1,4,0),
                            group("bag","Return",1,1,0),group("pack","Issue",1,0,2),
                            group("pack","Receipt",1,11,0)]
                movement_filters={"start":movement_day,"end":movement_day,"category":movement_category}
                movement_csv="/api/v1/reports/export/movements"
                movement_header=["Category","Unit","Movement type","Entries","Inbound units","Outbound units","Net change"]

                def assert_movement_report(headers,query,expected,neutralize=False):
                    r=client.get("/api/v1/reports",headers=headers,params=query)
                    self.assertEqual(r.status_code,200,r.text)
                    self.assertEqual(r.json()["movements"],expected)
                    self.assertNotIn(marker,r.text)
                    exported=client.get(movement_csv,headers=headers,params=query)
                    self.assertEqual(exported.status_code,200,exported.text)
                    self.assertIn("text/csv",exported.headers["content-type"])
                    self.assertIn("agrigrow-movements.csv",exported.headers["content-disposition"])
                    expected_csv=[movement_header]
                    for row in expected:
                        labels=[row[k] for k in ("category","unit","kind")]
                        if neutralize:
                            labels[:2]=["'"+v for v in labels[:2]]
                        expected_csv.append(labels+[str(row[k]) for k in ("count","inbound","outbound","net")])
                    self.assertEqual(list(csv.reader(io.StringIO(exported.text))),expected_csv)
                    self.assertNotIn(marker,exported.text)

                assert_movement_report(active_mh,movement_filters,store1)
                assert_movement_report(mh2,movement_filters,store2)
                assert_movement_report(ah,movement_filters,all_stores)
                for sid,expected in ((store,store1),(report_stores[1],store2),(report_stores[0],historical)):
                    assert_movement_report(ah,{**movement_filters,"store_id":sid},expected)
                assert_movement_report(ah,{**movement_filters,"start":"2042-05-03","end":"2042-05-03"},
                                       [group("bag","Opening",1,101,0)])
                assert_movement_report(ah,{**movement_filters,"start":"2042-05-04","end":"2042-05-04"},[])
                assert_movement_report(ah,{**movement_filters,"category":"No such movement category"},[])
                assert_movement_report(active_mh,{**movement_filters,"category":formula_category},
                                       [group(formula_unit,"Receipt",1,3,0,formula_category)],neutralize=True)
                for endpoint in ("/api/v1/reports",movement_csv):
                    self.assertEqual(client.get(endpoint,params=movement_filters).status_code,401)
                    for headers in (fh,sh):
                        self.assertEqual(client.get(endpoint,headers=headers,params=movement_filters).status_code,403)
                    for headers in (active_mh,mh2):
                        for sid in (store,report_stores[0],report_stores[1]):
                            self.assertEqual(client.get(endpoint,headers=headers,params={**movement_filters,"store_id":sid}).status_code,403)
                    self.assertEqual(client.get(endpoint,headers=ah,params={**movement_filters,"store_id":999999}).status_code,404)
                    for invalid in ("","0","-1","+1","01","1.5","1 OR 1=1",str(2**31)):
                        self.assertEqual(client.get(endpoint,headers=ah,params={**movement_filters,"store_id":invalid}).status_code,422)
                    self.assertEqual(client.get(endpoint,headers=ah,params=[*movement_filters.items(),("store_id",store),("store_id",report_stores[1])]).status_code,422)
                    self.assertEqual(client.get(endpoint,headers=ah,params={**movement_filters,"start":"2042-05-03"}).status_code,422)
                    self.assertEqual(client.get(endpoint,headers=ah,params={**movement_filters,"start":"2042-W18-5"}).status_code,422)
                # Detail uses the exact selected movement group and
                # restricted runtime role; aggregate totals remain page-independent.
                movement_detail="/api/v1/reports/movement-detail"
                query={**movement_filters,"group_category":movement_category,"unit":"bag","kind":"Adjustment"}
                response=client.get(movement_detail,headers=active_mh,params={**query,"limit":1})
                self.assertEqual(response.status_code,200,response.text)
                page=response.json()
                self.assertEqual(set(page),{"start","end","category","group_category","unit","kind","store_id",
                                            "count","inbound","outbound","net","limit","before_id","items","next_before_id"})
                self.assertEqual((page["store_id"],page["count"],page["inbound"],page["outbound"],page["net"],page["limit"],page["before_id"]),
                                 (store,2,5,3,2,1,None))
                self.assertEqual(len(page["items"]),1)
                row=page["items"][0]
                self.assertEqual(set(row),{"id","store_id","listing_id","sku","category","unit","kind","date","delta"})
                self.assertEqual((row["store_id"],row["sku"],row["category"],row["unit"],row["kind"],row["date"],row["delta"]),
                                 (store,"CI-MOVE-BAG-1",movement_category,"bag","Adjustment",movement_day,-3))
                self.assertEqual(page["next_before_id"],row["id"])
                self.assertNotIn(marker,response.text)
                older=client.get(movement_detail,headers=active_mh,params={**query,"limit":1,"before_id":row["id"]}).json()
                self.assertEqual((older["count"],older["inbound"],older["outbound"],older["net"],older["next_before_id"]),(2,5,3,2,None))
                self.assertEqual(len(older["items"]),1)
                self.assertLess(older["items"][0]["id"],row["id"])
                self.assertEqual((older["items"][0]["sku"],older["items"][0]["delta"]),("CI-MOVE-BAG-1",5))
                other=client.get(movement_detail,headers=mh2,params={**query,"category":""})
                self.assertEqual(other.status_code,200,other.text)
                out=other.json()
                self.assertEqual((out["store_id"],out["count"],out["inbound"],out["outbound"],out["net"],out["limit"]),
                                 (report_stores[1],2,7,4,3,25))
                self.assertEqual([(r["sku"],r["delta"]) for r in out["items"]],[("CI-MOVE-BAG-2",-4),("CI-MOVE-BAG-2",7)])
                self.assertNotIn(marker,other.text)
                self.assertNotIn("CI-MOVE-BAG-1",other.text)
                for headers in (ah,fh,sh):
                    self.assertEqual(client.get(movement_detail,headers=headers,params=query).status_code,403)
                self.assertEqual(client.get(movement_detail,headers=active_mh,params={**query,"store_id":report_stores[1]}).status_code,422)
                self.assertEqual(client.get(movement_detail,headers=active_mh,params=[*query.items(),("unit","pack")]).status_code,422)
                self.assertEqual(client.get(movement_detail,headers=active_mh,params={**query,"limit":51}).status_code,422)
                # Order-status CSV under the restricted application role: only
                # current status/count, sharing the report's creation date and
                # same-store category semantics, including inactive history.
                order_category, mixed_category="CI order status report","CI mixed order category"
                order_day="2043-06-02"
                first_time,last_time=order_day+"T00:00:00+00:00",order_day+"T23:59:59.999999+00:00"
                prior_time,next_time="2043-06-01T23:59:59+00:00","2043-06-03T00:00:00+00:00"
                order_marker="private CI order status fixture marker"
                with transaction(app.DB,True) as db:
                    def order_listing(sid,sku,category=order_category,active=1):
                        return app.insert_id(db,"INSERT INTO listings(store_id,sku,name,category,unit,price,active) VALUES(?,?,?,?,?,?,?)",
                                             (sid,sku,order_marker,category,"bag",100,active))
                    def report_order(sid,status,created,lines,completed_at=None):
                        oid=app.insert_id(db,"INSERT INTO orders(store_id,farmer_id,status,fulfillment,payment_method,contact,total,created,updated,completed_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
                                          (sid,farmer,status,"Pickup","Cash",order_marker,100*len(lines),created,created,completed_at))
                        for lid in lines:
                            db.execute("INSERT INTO order_lines(order_id,listing_id,name,sku,unit,qty,price) VALUES(?,?,?,?,?,?,?)",
                                       (oid,lid,order_marker,"CI order fixture","bag",1,100))
                    first=order_listing(store,"CI-OSC-A")
                    second=order_listing(store,"CI-OSC-B",active=0)
                    mixed=order_listing(store,"CI-OSC-MIX",mixed_category)
                    foreign=order_listing(report_stores[1],"CI-OSC-FOREIGN")
                    foreign_mixed=order_listing(report_stores[1],"CI-OSC-FOREIGN-MIX",mixed_category)
                    retired=order_listing(report_stores[0],"CI-OSC-HIST",active=0)
                    report_order(store,"Submitted",first_time,[first,second,mixed])
                    report_order(store,"Completed",last_time,[second],next_time)
                    report_order(store,"Cancelled",first_time,[mixed])
                    report_order(store,"Confirmed",prior_time,[first])
                    report_order(store,"Ready",next_time,[first])
                    report_order(report_stores[1],"Confirmed",first_time,[foreign])
                    report_order(report_stores[1],"Completed",last_time,[foreign,foreign_mixed],next_time)
                    report_order(report_stores[0],"Cancelled",last_time,[retired])

                sales_day="2043-06-03"
                sales_path="/api/v1/reports/sales-detail"
                sales_params={"date":sales_day,"category":order_category}
                for headers,sid,lid in ((active_mh,store,second),(mh2,report_stores[1],foreign)):
                    detail=client.get(sales_path,headers=headers,params=sales_params)
                    self.assertEqual(detail.status_code,200,detail.text)
                    value=detail.json()
                    self.assertEqual((value["date"],value["category"],value["store_id"]),(sales_day,order_category,sid))
                    self.assertEqual(len(value["items"]),1)
                    line=value["items"][0]
                    self.assertEqual((line["listing_id"],line["store_id"],line["date"],line["qty"],line["returned"],line["price"]),(lid,sid,sales_day,1,0,100))
                    self.assertNotIn("contact",line)
                    report=client.get("/api/v1/reports",headers=headers,params={"start":sales_day,"end":sales_day,"category":order_category})
                    self.assertEqual(report.json()["trend"],[{"date":sales_day,"sales":100,"units":1}])
                    self.assertEqual(client.get(sales_path,headers=headers,params={**sales_params,"store_id":sid}).status_code,422)
                for headers in (ah,fh,sh):
                    self.assertEqual(client.get(sales_path,headers=headers,params=sales_params).status_code,403)
                self.assertEqual(client.get(sales_path,params=sales_params).status_code,401)

                sales_pages="/api/v1/reports/sales-detail-page"
                for headers,sid,lid in ((active_mh,store,second),(mh2,report_stores[1],foreign)):
                    legacy=client.get(sales_path,headers=headers,params=sales_params).json()
                    page=client.get(sales_pages,headers=headers,params=sales_params)
                    self.assertEqual(page.status_code,200,page.text)
                    self.assertEqual(page.json(),{"date":sales_day,"category":order_category,"store_id":sid,"count":1,
                                                  "sales":100,"units":1,"limit":25,"before_id":None,
                                                  "items":legacy["items"],"next_before_id":None})
                    self.assertEqual(set(page.json()["items"][0]),{"order_id","store_id","date","line_id","listing_id",
                                                                  "name","sku","unit","category","qty","returned","price"})
                    self.assertEqual(client.get(sales_pages,headers=headers,params={**sales_params,"store_id":sid}).status_code,422)
                # The second store has two completed lines spanning categories.
                # Descending keyset pages must preserve whole-day totals.
                all_sales={"date":sales_day,"category":"","limit":1}
                legacy_all=client.get(sales_path,headers=mh2,params={"date":sales_day}).json()["items"]
                expected_lines=sorted(legacy_all,key=lambda line:line["line_id"],reverse=True)
                self.assertEqual(len(expected_lines),2)
                first_page=client.get(sales_pages,headers=mh2,params=all_sales)
                self.assertEqual(first_page.status_code,200,first_page.text)
                first_page=first_page.json()
                cursor=expected_lines[0]["line_id"]
                expected_header={"date":sales_day,"category":"","store_id":report_stores[1],"count":2,"sales":200,
                                 "units":2,"limit":1}
                self.assertEqual(first_page,{**expected_header,"before_id":None,"items":expected_lines[:1],"next_before_id":cursor})
                second_page=client.get(sales_pages,headers=mh2,params={**all_sales,"before_id":cursor})
                self.assertEqual(second_page.status_code,200,second_page.text)
                self.assertEqual(second_page.json(),{**expected_header,"before_id":cursor,"items":expected_lines[1:],"next_before_id":None})
                empty=client.get(sales_pages,headers=mh2,params={**all_sales,"category":"No such category"}).json()
                self.assertEqual(empty,{**expected_header,"category":"No such category","count":0,"sales":0,"units":0,
                                         "before_id":None,"items":[],"next_before_id":None})
                for headers in (ah,fh,sh):
                    self.assertEqual(client.get(sales_pages,headers=headers,params=sales_params).status_code,403)
                self.assertEqual(client.get(sales_pages,params=sales_params).status_code,401)
                for invalid in ({"limit":51},{"limit":"01"},{"before_id":"0"},{"date":"2043-02-30"}):
                    self.assertEqual(client.get(sales_pages,headers=mh2,params={**sales_params,**invalid}).status_code,422)
                self.assertEqual(client.get(sales_pages,headers=mh2,params=[*sales_params.items(),("category",order_category)]).status_code,422)

                # Real restricted-role PostgreSQL large-day paging, isolated
                # by date and category from the preceding report fixtures.
                large_day,large_category="2047-09-02","CI high volume sales"
                large_time=large_day+"T10:00:00+00:00"
                with transaction(app.DB,True) as db:
                    large_listing=order_listing(store,"CI-SALES-LARGE",large_category,active=0)
                    for _ in range(501):
                        report_order(store,"Completed",large_time,[large_listing],large_time)
                large_query={"date":large_day,"category":large_category,"limit":50}
                self.assertEqual(client.get(sales_path,headers=active_mh,params={"date":large_day,"category":large_category}).status_code,422)
                large_totals=client.get("/api/v1/reports",headers=active_mh,params={"start":large_day,"end":large_day,"category":large_category})
                self.assertEqual(large_totals.status_code,200,large_totals.text)
                self.assertEqual(large_totals.json()["trend"],[{"date":large_day,"sales":50100,"units":501}])
                seen=set()
                cursor=None
                for page_index in range(11):
                    query=large_query if cursor is None else {**large_query,"before_id":cursor}
                    page=client.get(sales_pages,headers=active_mh,params=query)
                    self.assertEqual(page.status_code,200,page.text)
                    page=page.json()
                    self.assertEqual((page["store_id"],page["count"],page["sales"],page["units"],page["before_id"]),
                                     (store,501,50100,501,cursor))
                    self.assertEqual(len(page["items"]),50 if page_index<10 else 1)
                    ids=[x["line_id"] for x in page["items"]]
                    self.assertEqual(ids,sorted(ids,reverse=True))
                    self.assertTrue(cursor is None or max(ids)<cursor)
                    self.assertTrue(seen.isdisjoint(ids))
                    self.assertTrue(all((x["store_id"],x["listing_id"],x["date"],x["qty"],x["returned"],x["price"])
                                        ==(store,large_listing,large_day,1,0,100) for x in page["items"]))
                    seen.update(ids)
                    cursor=page["next_before_id"]
                    self.assertEqual(cursor,ids[-1] if page_index<10 else None)
                self.assertEqual(len(seen),501)

                order_filters={"start":order_day,"end":order_day,"category":order_category}
                order_csv="/api/v1/reports/export/orders"
                def assert_order_export(headers,query,expected):
                    r=client.get("/api/v1/reports",headers=headers,params=query)
                    self.assertEqual(r.status_code,200,r.text)
                    self.assertEqual(r.json()["orders"],[{"status":status,"count":count} for status,count in expected])
                    exported=client.get(order_csv,headers=headers,params=query)
                    self.assertEqual(exported.status_code,200,exported.text)
                    self.assertIn("text/csv",exported.headers["content-type"])
                    self.assertIn("agrigrow-orders.csv",exported.headers["content-disposition"])
                    self.assertEqual(list(csv.reader(io.StringIO(exported.text))),
                                     [["Current status","Orders"]]+[[status,str(count)] for status,count in expected])
                    self.assertNotIn(order_marker,exported.text)
                own_orders=[("Completed",1),("Submitted",1)]
                foreign_orders=[("Completed",1),("Confirmed",1)]
                retired_orders=[("Cancelled",1)]
                all_orders=[("Cancelled",1),("Completed",2),("Confirmed",1),("Submitted",1)]
                assert_order_export(active_mh,order_filters,own_orders)
                assert_order_export(mh2,order_filters,foreign_orders)
                assert_order_export(ah,order_filters,all_orders)
                for sid,expected in ((store,own_orders),(report_stores[1],foreign_orders),(report_stores[0],retired_orders)):
                    assert_order_export(ah,{**order_filters,"store_id":sid},expected)
                assert_order_export(ah,{**order_filters,"category":mixed_category},
                                    [("Cancelled",1),("Completed",1),("Submitted",1)])
                assert_order_export(ah,{**order_filters,"category":""},
                                    [("Cancelled",2),("Completed",2),("Confirmed",1),("Submitted",1)])
                assert_order_export(ah,{**order_filters,"start":"2043-06-01","end":"2043-06-01"},[("Confirmed",1)])
                assert_order_export(ah,{**order_filters,"start":"2043-06-03","end":"2043-06-03"},[("Ready",1)])
                assert_order_export(ah,{**order_filters,"start":"2043-06-04","end":"2043-06-04"},[])
                assert_order_export(ah,{**order_filters,"category":"No such order category"},[])
                for endpoint in ("/api/v1/reports",order_csv):
                    self.assertEqual(client.get(endpoint,params=order_filters).status_code,401)
                    for headers in (fh,sh):
                        self.assertEqual(client.get(endpoint,headers=headers,params=order_filters).status_code,403)
                    for headers in (active_mh,mh2):
                        for sid in (store,report_stores[0],report_stores[1]):
                            self.assertEqual(client.get(endpoint,headers=headers,params={**order_filters,"store_id":sid}).status_code,403)
                    self.assertEqual(client.get(endpoint,headers=ah,params={**order_filters,"store_id":999999}).status_code,404)
                    for invalid in ("","0","-1","+1","01","1.5","1 OR 1=1",str(2**31)):
                        self.assertEqual(client.get(endpoint,headers=ah,params={**order_filters,"store_id":invalid}).status_code,422)
                    self.assertEqual(client.get(endpoint,headers=ah,params=[*order_filters.items(),("store_id",store),("store_id",report_stores[1])]).status_code,422)
                    for invalid_range in ({"start":"2043-06-03"},{"end":"2043-02-30"},{"start":"2043-W22-5"}):
                        self.assertEqual(client.get(endpoint,headers=ah,params={**order_filters,**invalid_range}).status_code,422)
                detail_path="/api/v1/reports/order-detail"
                for headers,sid in ((active_mh,store),(mh2,report_stores[1])):
                    query={**order_filters,"status":"Completed","limit":1}
                    result=client.get(detail_path,headers=headers,params=query)
                    self.assertEqual(result.status_code,200,result.text)
                    result=result.json()
                    self.assertEqual((result["count"],result["store_id"],result["next_before_id"]),(1,sid,None))
                    self.assertEqual(result["items"],[{"id":result["items"][0]["id"],"store_id":sid,"status":"Completed","date":order_day}])
                    self.assertEqual(client.get(detail_path,headers=headers,params={**query,"before_id":result["items"][0]["id"]}).json()["items"],[])
                    self.assertEqual(client.get(detail_path,headers=headers,params={**query,"store_id":sid}).status_code,422)
                for headers in (ah,fh,sh):
                    self.assertEqual(client.get(detail_path,headers=headers,params={**order_filters,"status":"Completed"}).status_code,403)
                # Procurement CSV shares the dashboard aggregate and restricted
                # runtime-role query; these synthetic POs exercise all valid
                # statuses, inactive history, and creation-date boundaries.
                po_category,other_po_category="CI procurement report","CI other procurement category"
                po_day="2044-07-03"
                po_early,po_late=po_day+"T00:00:00+00:00",po_day+"T23:59:59.999999+00:00"
                po_before,po_after="2044-07-02T23:59:59+00:00","2044-07-04T00:00:00+00:00"
                po_marker="private CI procurement fixture marker"
                with transaction(app.DB,True) as db:
                    def po_listing(sid,sku,group=po_category,active=1):
                        return app.insert_id(db,"INSERT INTO listings(store_id,sku,name,category,unit,price,active) VALUES(?,?,?,?,?,?,?)",
                                             (sid,sku,po_marker,group,"bag",100,active))
                    def po_supplier(sid,active=1):
                        return app.insert_id(db,"INSERT INTO suppliers(store_id,name,contact,lead_days,active) VALUES(?,?,?,?,?)",
                                             (sid,po_marker,po_marker,2,active))
                    def report_po(sid,sup,lid,status,qty,accepted,created):
                        db.execute("INSERT INTO pos(store_id,supplier_id,listing_id,status,qty,received,cost,eta,created) VALUES(?,?,?,?,?,?,?,?,?)",
                                   (sid,sup,lid,status,qty,accepted,987654321,po_day,created))
                    first=po_listing(store,"CI-PC-A")
                    second=po_listing(store,"CI-PC-B",active=0)
                    mixed=po_listing(store,"CI-PC-MIX",other_po_category)
                    foreign=po_listing(report_stores[1],"CI-PC-FOREIGN")
                    retired=po_listing(report_stores[0],"CI-PC-HIST",active=0)
                    own_sup,foreign_sup,retired_sup=po_supplier(store),po_supplier(report_stores[1]),po_supplier(report_stores[0],active=0)
                    report_po(store,own_sup,first,"Approved",11,0,po_early)
                    report_po(store,own_sup,second,"Approved",5,0,po_late)
                    report_po(store,own_sup,first,"Draft",3,0,po_early)
                    report_po(store,own_sup,second,"Partial",8,3,po_late)
                    report_po(store,own_sup,second,"Received",4,4,po_late)
                    report_po(store,own_sup,mixed,"Draft",90,0,po_early)
                    report_po(store,own_sup,first,"Draft",40,0,po_before)
                    report_po(store,own_sup,first,"Received",50,50,po_after)
                    report_po(report_stores[1],foreign_sup,foreign,"Partial",9,2,po_early)
                    report_po(report_stores[0],retired_sup,retired,"Received",6,6,po_late)

                po_filters={"start":po_day,"end":po_day,"category":po_category}
                po_csv="/api/v1/reports/export/procurement"
                def assert_po_export(headers,query,expected):
                    r=client.get("/api/v1/reports",headers=headers,params=query)
                    self.assertEqual(r.status_code,200,r.text)
                    self.assertEqual(r.json()["procurement"],
                                     [{"status":status,"count":count,"ordered":ordered,"received":accepted}
                                      for status,count,ordered,accepted in expected])
                    exported=client.get(po_csv,headers=headers,params=query)
                    self.assertEqual(exported.status_code,200,exported.text)
                    self.assertIn("text/csv",exported.headers["content-type"])
                    self.assertIn("agrigrow-procurement.csv",exported.headers["content-disposition"])
                    self.assertEqual(list(csv.reader(io.StringIO(exported.text))),
                                     [["Current status","Purchase orders","Ordered listing units","Accepted listing units","Outstanding listing units"]]+
                                     [[status,str(count),str(ordered),str(accepted),str(ordered-accepted)] for status,count,ordered,accepted in expected])
                    for private in (po_marker,"987654321","CI-PC-A","CI-PC-FOREIGN"):
                        self.assertNotIn(private,exported.text)
                own_pos=[("Approved",2,16,0),("Draft",1,3,0),("Partial",1,8,3),("Received",1,4,4)]
                foreign_pos=[("Partial",1,9,2)]
                retired_pos=[("Received",1,6,6)]
                all_pos=[("Approved",2,16,0),("Draft",1,3,0),("Partial",2,17,5),("Received",2,10,10)]
                assert_po_export(active_mh,po_filters,own_pos)
                assert_po_export(mh2,po_filters,foreign_pos)
                assert_po_export(ah,po_filters,all_pos)
                for sid,expected in ((store,own_pos),(report_stores[1],foreign_pos),(report_stores[0],retired_pos)):
                    assert_po_export(ah,{**po_filters,"store_id":sid},expected)
                assert_po_export(ah,{**po_filters,"category":other_po_category},[("Draft",1,90,0)])
                assert_po_export(ah,{**po_filters,"category":""},
                                 [("Approved",2,16,0),("Draft",2,93,0),("Partial",2,17,5),("Received",2,10,10)])
                assert_po_export(ah,{**po_filters,"start":"2044-07-02","end":"2044-07-02"},[("Draft",1,40,0)])
                assert_po_export(ah,{**po_filters,"start":"2044-07-04","end":"2044-07-04"},[("Received",1,50,50)])
                assert_po_export(ah,{**po_filters,"start":"2044-07-05","end":"2044-07-05"},[])
                assert_po_export(ah,{**po_filters,"category":"No such procurement category"},[])
                for endpoint in ("/api/v1/reports",po_csv):
                    self.assertEqual(client.get(endpoint,params=po_filters).status_code,401)
                    for headers in (fh,sh):
                        self.assertEqual(client.get(endpoint,headers=headers,params=po_filters).status_code,403)
                    for headers in (active_mh,mh2):
                        for sid in (store,report_stores[0],report_stores[1]):
                            self.assertEqual(client.get(endpoint,headers=headers,params={**po_filters,"store_id":sid}).status_code,403)
                    self.assertEqual(client.get(endpoint,headers=ah,params={**po_filters,"store_id":999999}).status_code,404)
                    for invalid in ("","0","-1","+1","01","1.5","1 OR 1=1",str(2**31)):
                        self.assertEqual(client.get(endpoint,headers=ah,params={**po_filters,"store_id":invalid}).status_code,422)
                    self.assertEqual(client.get(endpoint,headers=ah,params=[*po_filters.items(),("store_id",store),("store_id",report_stores[1])]).status_code,422)
                    for invalid_range in ({"start":"2044-07-04"},{"end":"2044-02-30"},{"start":"2044-W26-5"}):
                        self.assertEqual(client.get(endpoint,headers=ah,params={**po_filters,**invalid_range}).status_code,422)
                detail_path="/api/v1/reports/procurement-detail"
                query={**po_filters,"status":"Approved","limit":1}
                response=client.get(detail_path,headers=active_mh,params=query)
                self.assertEqual(response.status_code,200,response.text)
                page=response.json()
                self.assertEqual((page["store_id"],page["count"],page["ordered"],page["received"]),(store,2,16,0))
                self.assertEqual(page["items"][0]["sku"],"CI-PC-B")
                self.assertEqual(page["items"][0]["ordered"],5)
                self.assertEqual(set(page["items"][0]),{"id","store_id","status","date","listing_id","sku","category","unit","ordered","received"})
                self.assertEqual(page["next_before_id"],page["items"][0]["id"])
                older=client.get(detail_path,headers=active_mh,params={**query,"before_id":page["next_before_id"]}).json()
                self.assertEqual((older["count"],older["ordered"],older["received"],older["next_before_id"]),(2,16,0,None))
                self.assertEqual(older["items"][0]["sku"],"CI-PC-A")
                other=client.get(detail_path,headers=mh2,params={**query,"status":"Partial"}).json()
                self.assertEqual((other["store_id"],other["count"],other["ordered"],other["received"]),(report_stores[1],1,9,2))
                self.assertEqual(client.get(detail_path,headers=active_mh,params={**query,"store_id":store}).status_code,422)
                for headers in (ah,fh,sh):
                    self.assertEqual(client.get(detail_path,headers=headers,params=query).status_code,403)
                # Current inventory CSV shares active-listing scope with BI;
                # validate manager detail versus admin aggregates under the
                # same restricted runtime role. No new database grants.
                inventory_category,formula_group="CI inventory snapshot",'+CI inventory, "formula"'
                formula_name,formula_unit='=CI inventory, "formula"',"@CI inventory unit"
                manager_header=["Product","Category","Unit","On hand","Reserved","Available","Threshold","Stock status"]
                admin_header=["Category","Active listings","At/below threshold","Out of stock"]
                inventory_path="/api/v1/reports/export/inventory"
                with transaction(app.DB,True) as db:
                    def inventory_listing(sid,sku,name,on_hand,reserved,threshold,unit="bag",group=inventory_category,active=1):
                        return app.insert_id(db,"INSERT INTO listings(store_id,sku,name,category,unit,price,on_hand,reserved,threshold,active) VALUES(?,?,?,?,?,?,?,?,?,?)",
                                             (sid,sku,name,group,unit,987654321,on_hand,reserved,threshold,active))
                    out=inventory_listing(store,"CI-INV-OUT","A reserved completely",7,7,0)
                    low=inventory_listing(store,"CI-INV-LOW",'B low, "quoted"',12,4,8,"piece")
                    healthy=inventory_listing(store,"CI-INV-GOOD","C healthy",9,2,4,"pack")
                    inventory_listing(store,"CI-INV-HIDDEN","Inactive private name",100,0,5,active=0)
                    foreign=inventory_listing(report_stores[1],"CI-INV-OTHER","Other private name",5,0,2,"piece")
                    old=inventory_listing(report_stores[0],"CI-INV-RETIRED","Retired private name",6,6,1)
                    formula=inventory_listing(store,"CI-INV-FORMULA",formula_name,4,1,1,formula_unit,formula_group)
                inventory_filters={"start":"2046-04-11","end":"2046-04-11","category":inventory_category}
                own_inventory=[["A reserved completely",inventory_category,"bag","7","7","0","0","Out of stock"],
                               ['B low, "quoted"',inventory_category,"piece","12","4","8","8","Low stock"],
                               ["C healthy",inventory_category,"pack","9","2","7","4","In stock"]]
                def assert_inventory_export(headers,query,csv_header,expected,ids):
                    r=client.get("/api/v1/reports",headers=headers,params=query)
                    self.assertEqual(r.status_code,200,r.text)
                    report=r.json()
                    self.assertEqual({x["id"] for x in report["inventory"]},set(ids))
                    exported=client.get(inventory_path,headers=headers,params=query)
                    self.assertEqual(exported.status_code,200,exported.text)
                    self.assertIn("text/csv",exported.headers["content-type"])
                    self.assertIn("agrigrow-inventory.csv",exported.headers["content-disposition"])
                    self.assertEqual(exported.headers.get("cache-control"),"no-store")
                    self.assertEqual(list(csv.reader(io.StringIO(exported.text))),[csv_header]+expected)
                    for private in ("987654321","CI-INV-","Inactive private name"):
                        self.assertNotIn(private,exported.text)
                    return report,exported.text
                own_snapshot,own_csv=assert_inventory_export(active_mh,inventory_filters,manager_header,own_inventory,[out,low,healthy])
                self.assertEqual(own_snapshot["low_stock"],2)
                snapshot_by_id={x["id"]:x for x in own_snapshot["inventory"]}
                for row,lid in zip(own_inventory,[out,low,healthy]):
                    self.assertEqual([str(snapshot_by_id[lid][k]) for k in ("on_hand","reserved","available","threshold")],row[3:7])
                later_snapshot,later_csv=assert_inventory_export(active_mh,{**inventory_filters,"start":"2090-01-01","end":"2090-01-02"},
                                                                  manager_header,own_inventory,[out,low,healthy])
                self.assertEqual(later_csv,own_csv)
                self.assertEqual({x["id"]:x for x in later_snapshot["inventory"]},snapshot_by_id)
                assert_inventory_export(mh2,inventory_filters,manager_header,
                                        [["Other private name",inventory_category,"piece","5","0","5","2","In stock"]],[foreign])
                for sid,ids,expected in ((store,[out,low,healthy],[inventory_category,"3","2","1"]),
                                         (report_stores[1],[foreign],[inventory_category,"1","0","0"]),
                                         (report_stores[0],[old],[inventory_category,"1","1","1"]),
                                         (None,[out,low,healthy,foreign,old],[inventory_category,"5","3","2"])):
                    query={**inventory_filters,"store_id":sid} if sid is not None else inventory_filters
                    snapshot,content=assert_inventory_export(ah,query,admin_header,[expected],ids)
                    self.assertEqual(snapshot["low_stock"],int(expected[2]))
                    for private in ("A reserved completely","B low","C healthy","Other private name","Retired private name","bag","piece","pack"):
                        self.assertNotIn(private,content)
                assert_inventory_export(active_mh,{**inventory_filters,"category":formula_group},manager_header,
                                        [["'"+formula_name,"'"+formula_group,"'"+formula_unit,"4","1","3","1","In stock"]],[formula])
                assert_inventory_export(ah,{**inventory_filters,"category":formula_group},admin_header,
                                        [["'"+formula_group,"1","0","0"]],[formula])
                for headers,csv_header in ((active_mh,manager_header),(ah,admin_header)):
                    assert_inventory_export(headers,{**inventory_filters,"category":"No such inventory snapshot category"},csv_header,[],[])
                self.assertEqual(client.get(inventory_path,params=inventory_filters).status_code,401)
                for headers in (fh,sh):
                    self.assertEqual(client.get(inventory_path,headers=headers,params=inventory_filters).status_code,403)
                for headers in (active_mh,mh2):
                    for sid in (store,report_stores[0],report_stores[1]):
                        self.assertEqual(client.get(inventory_path,headers=headers,params={**inventory_filters,"store_id":sid}).status_code,403)
                self.assertEqual(client.get(inventory_path,headers=ah,params={**inventory_filters,"store_id":999999}).status_code,404)
                for invalid in ("","0","-1","+1","01","1.5","1 OR 1=1",str(2**31)):
                    self.assertEqual(client.get(inventory_path,headers=ah,params={**inventory_filters,"store_id":invalid}).status_code,422)
                self.assertEqual(client.get(inventory_path,headers=ah,params=[*inventory_filters.items(),("store_id",store),("store_id",report_stores[1])]).status_code,422)
                for invalid_range in ({"start":"2046-04-12"},{"end":"2046-02-30"},{"start":"2046-W15-3"}):
                    self.assertEqual(client.get(inventory_path,headers=ah,params={**inventory_filters,**invalid_range}).status_code,422)
                # Audit paging/filtering uses only SELECT on the same audit
                # table from the restricted runtime role. Seed a sizeable set
                # through its preexisting INSERT grant (disposable DB only).
                audit_path="/api/v1/audit/history"
                audit_day="2050-06-15"
                audit_early,audit_late=audit_day+"T00:00:00+00:00",audit_day+"T23:59:59.999999+00:00"
                audit_previous,audit_next="2050-06-14T23:59:59+00:00","2050-06-16T00:00:00+00:00"
                audit_entity,audit_action="CI history entity","CI history action"
                audit_reason="CI history !%_\\ literal"
                audit_actor="CI Audit Actor"
                with transaction(app.DB,True) as db:
                    def add_audit(sid,actor,entity,ref,action,reason,created):
                        return app.insert_id(db,"INSERT INTO audit(store_id,actor,entity,ref,action,reason,created) VALUES(?,?,?,?,?,?,?)",
                                             (sid,actor,entity,ref,action,reason,created))
                    history_ids=[add_audit(store,audit_actor,audit_entity,880000+i,audit_action,audit_reason,
                                           audit_early if i==0 else audit_late) for i in range(305)]
                    audit_old=add_audit(store,audit_actor,audit_entity,889001,audit_action,audit_reason,audit_previous)
                    audit_new=add_audit(store,audit_actor,audit_entity,889002,audit_action,audit_reason,audit_next)
                    similar_id=add_audit(store,audit_actor,audit_entity,889003,audit_action,"CI history !abc literal",audit_early)
                    add_audit(store,audit_actor,"CI other entity",889004,"CI other action","Different reason",audit_late)
                    foreign_audit=add_audit(report_stores[1],"CI Foreign Actor","CI foreign entity",889005,"CI foreign action",audit_reason,audit_late)
                    inactive_audit=add_audit(report_stores[0],"CI Retired Actor","CI retired entity",889006,"CI retired action",audit_reason,audit_early)
                    platform_audit=add_audit(None,"CI Platform Actor","CI platform entity",889007,"CI platform action",audit_reason,audit_late)
                audit_filters={"q":"!%_\\","entity":audit_entity,"action":audit_action,"start":audit_day,"end":audit_day}

                def history(headers,query=None):
                    response=client.get(audit_path,headers=headers,params=query or {})
                    self.assertEqual(response.status_code,200,response.text)
                    result=response.json()
                    self.assertEqual(set(result),{"items","next_before_id","filters","options"})
                    return result

                first_history=history(active_mh,audit_filters)
                self.assertEqual(first_history["filters"],{**audit_filters,"store_id":""})
                fetched=[r["id"] for r in first_history["items"]]
                self.assertEqual(fetched,history_ids[::-1][:50])
                self.assertEqual(first_history["options"]["stores"],[])
                self.assertIn("CI other entity",first_history["options"]["entities"])
                self.assertIn("CI other action",first_history["options"]["actions"])
                self.assertNotIn("CI foreign entity",first_history["options"]["entities"])
                self.assertNotIn("CI foreign action",first_history["options"]["actions"])
                self.assertNotIn("CI retired entity",first_history["options"]["entities"])
                self.assertNotIn("CI platform entity",first_history["options"]["entities"])
                with transaction(app.DB,True) as db:
                    extra_event=add_audit(store,audit_actor,audit_entity,889008,audit_action,audit_reason,audit_late)
                cursor=first_history["next_before_id"]
                self.assertEqual(cursor,fetched[-1])
                while cursor is not None:
                    page=history(active_mh,{**audit_filters,"before_id":cursor,"limit":100})
                    ids=[r["id"] for r in page["items"]]
                    self.assertTrue(ids and max(ids)<cursor)
                    self.assertFalse(set(fetched)&set(ids))
                    fetched.extend(ids)
                    new_cursor=page["next_before_id"]
                    self.assertTrue(new_cursor is None or new_cursor==ids[-1]<cursor)
                    cursor=new_cursor
                self.assertEqual(fetched,history_ids[::-1])
                self.assertNotIn(extra_event,fetched)
                for q in ("AUDIT ACTOR","HiSTorY EnTiTY","HisTory AcTIon","LiTeRAL","889008"):
                    found=history(active_mh,{"q":q,"start":audit_day,"end":audit_day})
                    self.assertIn(extra_event,[r["id"] for r in found["items"]])
                    self.assertTrue(all(r["store_id"]==store for r in found["items"]))
                self.assertEqual([r["id"] for r in history(active_mh,{"q":"889001","end":"2050-06-14"})["items"]],[audit_old])
                self.assertEqual([r["id"] for r in history(active_mh,{"q":"889002","start":"2050-06-16"})["items"]],[audit_new])
                empty=history(active_mh,{"q":"CI Foreign Actor"})
                self.assertEqual(empty["items"],[])
                self.assertIsNone(empty["next_before_id"])
                self.assertEqual(empty["options"],first_history["options"])
                self.assertEqual(history(ah,{"q":"' OR 1=1 --"})["items"],[])
                latest=client.get("/api/v1/audit",headers=active_mh)
                self.assertEqual(latest.status_code,200,latest.text)
                self.assertEqual(len(latest.json()),300)
                self.assertTrue(all(r["store_id"]==store for r in latest.json()))
                self.assertNotIn(history_ids[0],[r["id"] for r in latest.json()])
                detail=client.get(f"{audit_path}/{history_ids[0]}",headers=active_mh)
                self.assertEqual(detail.status_code,200,detail.text)
                self.assertEqual(detail.json(),{"id":history_ids[0],"store_id":store,"actor":audit_actor,
                                                "entity":audit_entity,"ref":880000,"action":audit_action,
                                                "reason":audit_reason,"created":audit_early})
                for sid,audit_id in ((report_stores[1],foreign_audit),(report_stores[0],inactive_audit)):
                    scoped_history=history(ah,{"store_id":sid,"start":audit_day,"end":audit_day,"q":"!%_\\"})
                    self.assertEqual(scoped_history["filters"]["store_id"],str(sid))
                    self.assertEqual([r["id"] for r in scoped_history["items"]],[audit_id])
                    self.assertIn("CI platform entity",scoped_history["options"]["entities"])
                    self.assertIn(report_stores[0],scoped_history["options"]["stores"])
                    self.assertTrue(all(type(x) is int and x>0 for x in scoped_history["options"]["stores"]))
                    self.assertEqual(client.get(f"{audit_path}/{audit_id}",headers=ah).status_code,200)
                aggregate=history(ah,{"q":"!%_\\","start":audit_day,"end":audit_day})
                self.assertTrue({foreign_audit,inactive_audit,platform_audit,extra_event}.issubset(r["id"] for r in aggregate["items"]))
                self.assertNotIn(similar_id,[r["id"] for r in aggregate["items"]])
                self.assertEqual(client.get(f"{audit_path}/{platform_audit}",headers=ah).status_code,200)
                self.assertEqual([r["id"] for r in history(mh2,{"q":"!%_\\","start":audit_day,"end":audit_day})["items"]],[foreign_audit])
                for headers,id_ in ((active_mh,foreign_audit),(active_mh,inactive_audit),(active_mh,platform_audit),(mh2,history_ids[0])):
                    self.assertEqual(client.get(f"{audit_path}/{id_}",headers=headers).status_code,404)
                self.assertEqual(client.get(f"{audit_path}/999999",headers=ah).status_code,404)
                for endpoint in (audit_path,f"{audit_path}/{history_ids[0]}"):
                    self.assertEqual(client.get(endpoint).status_code,401)
                    for headers in (fh,sh):
                        self.assertEqual(client.get(endpoint,headers=headers).status_code,403)
                for headers in (active_mh,mh2):
                    for sid in (store,report_stores[0],report_stores[1],""):
                        self.assertEqual(client.get(audit_path,headers=headers,params={"store_id":sid}).status_code,403)
                self.assertEqual(client.get(audit_path,headers=ah,params={"store_id":999999}).status_code,404)
                for q in ({"before_id":str(2**100)},{"before_id":0},{"limit":101},{"limit":0},{"limit":"1.5"},
                          {"start":"2050-06-16","end":audit_day},{"start":"2050-W12-2"},{"end":"2050-02-30"},
                          {"q":"x"*201},{"entity":"x"*101},{"action":"x"*101},{"q":"x\ny"},{"unknown":"x"}):
                    self.assertEqual(client.get(audit_path,headers=ah,params=q).status_code,422)
                for key,value in (("q","literal"),("entity",audit_entity),("action",audit_action),("store_id",store),
                                  ("start",audit_day),("end",audit_day),("limit",5),("before_id",extra_event)):
                    self.assertEqual(client.get(audit_path,headers=ah,params=[(key,value),(key,value)]).status_code,422)
                for invalid in ("0","-1","x",str(2**100)):
                    self.assertEqual(client.get(f"{audit_path}/{invalid}",headers=ah).status_code,422)
                # New draft source revalidation uses the existing restricted
                # runtime role, not the owner or any new UPDATE grants. These
                # uniquely scoped fixtures follow the preview and exact report
                # assertions so they cannot change their expected totals.
                with psycopg.connect(TEST_URL,autocommit=True) as owner:
                    updatable={name for name,allowed in owner.execute("""SELECT a.attname,
                        has_column_privilege('agrigrow_app','agrigrow.pos',a.attname,'UPDATE')
                        FROM pg_attribute a WHERE a.attrelid='agrigrow.pos'::regclass
                          AND a.attnum>0 AND NOT a.attisdropped""").fetchall() if allowed}
                    self.assertEqual(updatable,{"received","status"})
                with transaction(app.DB,True) as db:
                    draft_sid,other_sid=[
                        app.insert_id(db,"INSERT INTO suppliers(store_id,name,contact,lead_days) VALUES(?,?,?,?)",
                                      (s,"CI draft source supplier","",2)) for s in (store,report_stores[1])]
                    draft_lid,other_lid=[
                        app.insert_id(db,"INSERT INTO listings(store_id,sku,name,category,unit,price,on_hand) VALUES(?,?,?,?,?,?,?)",
                                      (s,"CI-DRAFT-RECHECK","CI draft source product","CI draft source","bag",500,0))
                        for s in (store,report_stores[1])]
                def source_snapshot():
                    with transaction(app.DB) as db:
                        return {table: app.rows(db,f"SELECT * FROM {table} ORDER BY id")
                                for table in ("pos","audit","receipts","movements","listings","suppliers")} | {
                                    "idempotency":app.rows(db,"SELECT * FROM idempotency ORDER BY user_id,operation,key")}
                draft_payload={"supplier_id":draft_sid,"listing_id":draft_lid,"qty":2,"cost":25,"eta":"2027-03-01"}
                request_key="ci-keyed-draft-create"
                def keyed_draft(data=draft_payload,key=request_key,headers=active_mh):
                    return client.post("/api/v1/purchase-orders",headers={**headers,"Idempotency-Key":key},json=data)
                before=source_snapshot()
                for bad_key in (""," ","x"*151):
                    self.assertEqual(keyed_draft(key=bad_key).status_code,422)
                self.assertEqual(source_snapshot(),before)
                # Two same-key concurrent requests exercise the PostgreSQL
                # serialized write/replay path under restricted runtime grants.
                with ThreadPoolExecutor(max_workers=2) as pool:
                    same_requests=list(pool.map(lambda _: keyed_draft(),range(2)))
                for result in same_requests:
                    self.assertEqual(result.status_code,200,result.text)
                draft=same_requests[0]
                self.assertEqual(same_requests[1].json(),draft.json())
                after=source_snapshot()
                for table in ("receipts","movements","listings","suppliers"):
                    self.assertEqual(after[table],before[table])
                for table in ("pos","audit","idempotency"):
                    self.assertEqual(len(after[table]),len(before[table])+1,table)
                self.assertEqual((after["audit"][-1]["entity"],after["audit"][-1]["ref"],after["audit"][-1]["action"]),
                                 ("PO",draft.json()["id"],"Drafted"))
                import json
                stored=next(r for r in after["idempotency"] if r["user_id"]==manager and r["key"]==request_key)
                self.assertEqual(json.loads(stored["response"]),draft.json())
                self.assertEqual(keyed_draft(dict(reversed(list(draft_payload.items())))).json(),draft.json())
                self.assertEqual(keyed_draft({**draft_payload,"eta":" 2027-03-01 "}).json(),draft.json())
                for field,value in (("supplier_id",other_sid),("listing_id",other_lid),("qty",3),("cost",26),("eta","2027-03-02")):
                    rejected=keyed_draft({**draft_payload,field:value})
                    self.assertEqual(rejected.status_code,409,rejected.text)
                    self.assertNotIn("cost",rejected.json())
                self.assertEqual(source_snapshot(),after)
                for headers,expected in (({},401),(fh,403),(sh,403),(ah,403),(mh2,404)):
                    baseline=source_snapshot()
                    denied=keyed_draft(headers=headers)
                    self.assertEqual(denied.status_code,expected,denied.text)
                    self.assertNotIn("cost",denied.json())
                    self.assertEqual(source_snapshot(),baseline)
                # Independent actor with the same key and own source creates a
                # separate draft, never receiving the previous actor's cached PO.
                foreign=keyed_draft({**draft_payload,"supplier_id":other_sid,"listing_id":other_lid},headers=mh2)
                self.assertEqual(foreign.status_code,200,foreign.text)
                self.assertNotEqual(foreign.json()["id"],draft.json()["id"])
                def deny_keyed(expected,data=draft_payload):
                    baseline=source_snapshot()
                    denied=keyed_draft(data)
                    self.assertEqual(denied.status_code,expected,denied.text)
                    self.assertNotIn("cost",denied.json())
                    self.assertEqual(source_snapshot(),baseline)
                with transaction(app.DB,True) as db:
                    db.execute("UPDATE users SET role='staff' WHERE id=?",(manager,))
                deny_keyed(403)
                with transaction(app.DB,True) as db:
                    db.execute("UPDATE users SET role='manager',store_id=? WHERE id=?",(report_stores[1],manager))
                deny_keyed(409)
                deny_keyed(409,{**draft_payload,"supplier_id":other_sid,"listing_id":other_lid})
                with transaction(app.DB,True) as db:
                    db.execute("UPDATE users SET store_id=?,active=0 WHERE id=?",(store,manager))
                deny_keyed(401)
                with transaction(app.DB,True) as db:
                    db.execute("UPDATE users SET active=1 WHERE id=?",(manager,))
                self.assertEqual(keyed_draft().json(),draft.json())
                draft_path=f"/api/v1/purchase-orders/{draft.json()['id']}"
                draft_before=client.get(draft_path,headers=active_mh)
                self.assertEqual(draft_before.status_code,200,draft_before.text)
                self.assertEqual((draft_before.json()["supplier_id"],draft_before.json()["listing_id"],
                                  draft_before.json()["status"],draft_before.json()["received"]),
                                 (draft_sid,draft_lid,"Draft",0))
                def reject_source(headers,request,expected=404):
                    before=source_snapshot()
                    response=client.post("/api/v1/purchase-orders",headers=headers,json=request)
                    self.assertEqual(response.status_code,expected,response.text)
                    if expected==404:
                        self.assertEqual(response.json(),{"detail":"Active supplier or product unavailable. Refresh draft data."})
                    self.assertEqual(source_snapshot(),before)
                for headers,expected in (({},401),(fh,403),(sh,403),(ah,403),(mh2,404)):
                    reject_source(headers,draft_payload,expected)
                for field,value in (("supplier_id",other_sid),("listing_id",other_lid),
                                    ("supplier_id",2147483647),("listing_id",2147483647)):
                    reject_source(active_mh,{**draft_payload,field:value})
                listing_path=f"/api/v1/listings/{draft_lid}"
                inactive_product=client.patch(listing_path,headers=active_mh,json={"active":0})
                self.assertEqual(inactive_product.status_code,200,inactive_product.text)
                self.assertEqual(inactive_product.json()["active"],0)
                reject_source(active_mh,draft_payload)
                unchanged=source_snapshot()
                self.assertEqual(keyed_draft(key="ci-keyed-draft-unavailable").status_code,404)
                self.assertEqual(keyed_draft().json(),draft.json())
                self.assertEqual(source_snapshot(),unchanged)
                self.assertEqual(client.get(draft_path,headers=active_mh).json(),draft_before.json())
                # Deactivation blocks new orders, not the approval and receiving
                # of already-created historical purchases.
                approval_key="ci-keyed-approve"
                def keyed_approve(key=approval_key,path=draft_path,headers=active_mh):
                    return client.post(path+"/approve",headers={**headers,"Idempotency-Key":key},json={})
                before=source_snapshot()
                for bad_key in (""," ","x"*151):
                    self.assertEqual(keyed_approve(key=bad_key).status_code,422)
                self.assertEqual(source_snapshot(),before)
                with ThreadPoolExecutor(max_workers=2) as pool:
                    approvals=list(pool.map(lambda _: keyed_approve(),range(2)))
                for response in approvals:
                    self.assertEqual(response.status_code,200,response.text)
                approved=approvals[0]
                self.assertEqual(approvals[1].json(),approved.json())
                self.assertEqual((approved.json()["status"],approved.json()["received"]),("Approved",0))
                after=source_snapshot()
                for table in ("receipts","movements","listings","suppliers"):
                    self.assertEqual(after[table],before[table])
                self.assertEqual(after["pos"],[
                    {**r,"status":"Approved"} if r["id"]==draft.json()["id"] else r for r in before["pos"]])
                for table in ("audit","idempotency"):
                    self.assertEqual(len(after[table]),len(before[table])+1,table)
                self.assertEqual((after["audit"][-1]["entity"],after["audit"][-1]["ref"],after["audit"][-1]["action"]),
                                 ("PO",draft.json()["id"],"Approved"))
                stored=next(r for r in after["idempotency"] if r["user_id"]==manager and r["key"]==approval_key)
                self.assertEqual(json.loads(stored["response"]),approved.json())
                def deny_approval(response,expected):
                    self.assertEqual(response.status_code,expected,response.text)
                    self.assertNotIn("cost",response.json())
                for headers,expected in (({},401),(fh,403),(sh,403),(ah,403),(mh2,404)):
                    deny_approval(keyed_approve(headers=headers),expected)
                deny_approval(keyed_approve(key="ci-new-key-after-approval"),409)
                deny_approval(client.post(draft_path+"/approve",headers=active_mh,json={}),409)
                foreign_path=f"/api/v1/purchase-orders/{foreign.json()['id']}"
                deny_approval(keyed_approve(path=foreign_path),404)
                self.assertEqual(keyed_approve().json(),approved.json())
                self.assertEqual(source_snapshot(),after)

                with transaction(app.DB,True) as db:
                    db.execute("UPDATE users SET role='staff' WHERE id=?",(manager,))
                deny_approval(keyed_approve(),403)
                with transaction(app.DB,True) as db:
                    db.execute("UPDATE users SET role='manager',store_id=? WHERE id=?",(report_stores[1],manager))
                deny_approval(keyed_approve(),404)
                deny_approval(keyed_approve(path=foreign_path),409)
                with transaction(app.DB,True) as db:
                    db.execute("UPDATE users SET store_id=?,active=0 WHERE id=?",(store,manager))
                deny_approval(keyed_approve(),401)
                with transaction(app.DB,True) as db:
                    db.execute("UPDATE users SET active=1 WHERE id=?",(manager,))
                    db.execute("UPDATE stores SET active=0 WHERE id=?",(store,))
                try:
                    deny_approval(keyed_approve(),401)
                finally:
                    with transaction(app.DB,True) as db:
                        db.execute("UPDATE stores SET active=1 WHERE id=?",(store,))
                self.assertEqual(source_snapshot(),after)

                partial=client.post(draft_path+"/receipts",
                                    headers={**sh,"Idempotency-Key":"ci-keyed-approve-partial"},json={"accepted":1})
                self.assertEqual(partial.status_code,200,partial.text)
                self.assertEqual((partial.json()["status"],partial.json()["received"]),("Partial",1))
                unchanged=source_snapshot()
                self.assertEqual(keyed_approve().json(),approved.json())
                self.assertEqual(source_snapshot(),unchanged)
                received=client.post(draft_path+"/receipts",
                                     headers={**sh,"Idempotency-Key":"ci-draft-recheck-history"},json={"accepted":1})
                self.assertEqual(received.status_code,200,received.text)
                self.assertEqual((received.json()["status"],received.json()["received"]),("Received",2))
                stock=next(r for r in client.get("/api/v1/inventory",headers=active_mh).json() if r["id"]==draft_lid)
                self.assertEqual((stock["active"],stock["on_hand"]),(0,2))
                history=client.get(draft_path,headers=active_mh).json()
                self.assertTrue(history["history_reconciled"])
                self.assertEqual((history["listing_id"],history["qty"],history["received"]),(draft_lid,2,2))
                unchanged=source_snapshot()
                self.assertEqual(keyed_approve().json(),approved.json())
                deny_approval(keyed_approve(key="ci-new-key-after-approval"),409)
                self.assertEqual(source_snapshot(),unchanged)
                reject_source(active_mh,draft_payload)
                unchanged=source_snapshot()
                self.assertEqual(keyed_draft().json(),draft.json())
                self.assertEqual(source_snapshot(),unchanged)
                active_product=client.patch(listing_path,headers=active_mh,json={"active":1})
                self.assertEqual(active_product.status_code,200,active_product.text)
                self.assertEqual(active_product.json()["active"],1)
                supplier=next(s for s in client.get("/api/v1/suppliers",headers=active_mh).json() if s["id"]==draft_sid)
                source={k:supplier[k] for k in ("name","contact","lead_days","active")}
                inactive={**source,"active":0}
                stale_supplier_path=f"/api/v1/suppliers/{draft_sid}"
                inactive_supplier=client.patch(stale_supplier_path,headers=active_mh,json={**inactive,"expected":source})
                self.assertEqual(inactive_supplier.status_code,200,inactive_supplier.text)
                reject_source(active_mh,draft_payload)
                unchanged=source_snapshot()
                self.assertEqual(keyed_draft().json(),draft.json())
                self.assertEqual(keyed_draft(key="ci-keyed-draft-unavailable").status_code,404)
                self.assertEqual(source_snapshot(),unchanged)
                active_supplier=client.patch(stale_supplier_path,headers=active_mh,json={**source,"expected":inactive})
                self.assertEqual(active_supplier.status_code,200,active_supplier.text)
                before=source_snapshot()
                new_draft=client.post("/api/v1/purchase-orders",headers=active_mh,json={**draft_payload,"cost":0})
                self.assertEqual(new_draft.status_code,200,new_draft.text)
                self.assertEqual((new_draft.json()["listing_id"],new_draft.json()["cost"],
                                  new_draft.json()["status"],new_draft.json()["received"]),(draft_lid,0,"Draft",0))
                after=source_snapshot()
                for table in ("receipts","movements","listings","suppliers","idempotency"):
                    self.assertEqual(after[table],before[table])
                self.assertEqual(after["pos"][:-1],before["pos"])
                self.assertEqual(len(after["pos"]),len(before["pos"])+1)
                self.assertEqual(after["audit"][:-1],before["audit"])
                self.assertEqual((after["audit"][-1]["entity"],after["audit"][-1]["ref"],after["audit"][-1]["action"]),
                                 ("PO",new_draft.json()["id"],"Drafted"))
                self.assertEqual(client.get(draft_path,headers=active_mh).json(),history)
                fresh=keyed_draft(key="ci-keyed-draft-unavailable")
                self.assertEqual(fresh.status_code,200,fresh.text)
                self.assertNotEqual(fresh.json()["id"],draft.json()["id"])
                final=source_snapshot()
                self.assertEqual(keyed_draft(key="ci-keyed-draft-unavailable").json(),fresh.json())
                self.assertEqual(source_snapshot(),final)
                valid_path=f"/api/v1/purchase-orders/{new_draft.json()['id']}"
                deny_approval(keyed_approve(path=valid_path),409)
                self.assertEqual(source_snapshot(),final)
                legacy=client.post(valid_path+"/approve",headers=active_mh,json={})
                self.assertEqual((legacy.status_code,legacy.json()["status"]),(200,"Approved"))
                unchanged=source_snapshot()
                self.assertEqual(unchanged["idempotency"],final["idempotency"])
                deny_approval(client.post(valid_path+"/approve",headers=active_mh,json={}),409)
                foreign_approval=keyed_approve(path=foreign_path,headers=mh2)
                self.assertEqual(foreign_approval.status_code,200,foreign_approval.text)
                self.assertEqual(foreign_approval.json()["id"],foreign.json()["id"])
                self.assertEqual(keyed_approve().json(),approved.json())
                revoked=client.post("/api/v1/auth/sign-out",headers=active_mh)
                self.assertEqual(revoked.status_code,200,revoked.text)
                unchanged=source_snapshot()
                deny_approval(keyed_approve(),401)
                self.assertEqual(source_snapshot(),unchanged)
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

                # Compact badge counts must work with the existing restricted
                # PostgreSQL grants; no per-notice data or privileged filter.
                summary_path="/api/v1/notifications/summary"
                self.assertEqual(client.get(summary_path).status_code,401)
                self.assertEqual(client.get(summary_path,headers=fh).status_code,401)
                manager_headers=auth("ci-manager@test.invalid","CI-manager-test-password")
                farmer_headers=auth("ci-farmer@test.invalid","CI-rotated-test-password")
                actors=[(manager_headers,store),(mh2,report_stores[1]),(sh,store),
                        (ah,None),(farmer_headers,None)]
                identified=[(h,sid,client.get("/api/v1/me",headers=h).json()["id"]) for h,sid in actors]
                with transaction(app.DB,True) as db:
                    fixture="CI notification summary fixture"
                    for headers,sid,uid in identified:
                        for read,scope in ((0,None),(1,None),(0,store),(1,store),
                                           (0,report_stores[1]),(1,report_stores[1])):
                            db.execute("INSERT INTO notifications(user_id,message,created,read,stock_store_id) VALUES(?,?,?,?,?)",
                                       (uid,fixture,app.now(),read,scope))
                    db.execute("""INSERT INTO notifications(user_id,message,created,read)
                        SELECT ?,?,?,mod(i,2) FROM generate_series(1,1001) AS t(i)""",
                               (manager,fixture,app.now()))
                    baseline=app.rows(db,"SELECT id,user_id,read,stock_store_id FROM notifications ORDER BY id")
                for headers,sid,uid in identified:
                    visible=[n for n in baseline if n["user_id"]==uid and
                             (n["stock_store_id"] is None or n["stock_store_id"]==sid)]
                    response=client.get(summary_path,headers=headers)
                    self.assertEqual(response.status_code,200,response.text)
                    self.assertEqual(response.headers.get("cache-control"),"no-store")
                    self.assertEqual(response.json(),{"user_id":uid,"total":len(visible),
                                                      "unread":sum(n["read"]==0 for n in visible)})
                    if uid==manager:
                        self.assertGreater(response.json()["total"],1000)
                    for query in ("?user_id=1","?store_id=2","?limit=1","?user_id=1&user_id=2"):
                        self.assertEqual(client.get(summary_path+query,headers=headers).status_code,422)
                # Page counts and row ranges share the same authorized
                # read-only transaction. Exercise actual restricted-role
                # PostgreSQL over a large fixture, all scopes and modes.
                page_path="/api/v1/notifications/page"
                self.assertEqual(client.get(page_path).status_code,401)
                self.assertEqual(client.get(page_path,headers=fh).status_code,401)
                with transaction(app.DB) as db:
                    notice_rows=app.rows(db,"SELECT id,user_id,message,created,read,stock_store_id FROM notifications ORDER BY id DESC")
                def notice_project(n):
                    result=dict(n)
                    sid=result.pop("stock_store_id")
                    if sid is not None: result.update(kind="stock_alert",store_id=sid)
                    return result
                for headers,sid,uid in identified:
                    visible=[notice_project(n) for n in notice_rows if n["user_id"]==uid and
                             (n["stock_store_id"] is None or n["stock_store_id"]==sid)]
                    unread=sum(n["read"]==0 for n in visible)
                    for mode in ("all","unread","read"):
                        expected=[n for n in visible if mode=="all" or n["read"]==(0 if mode=="unread" else 1)]
                        before=None
                        actual=[]
                        while True:
                            params={"mode":mode,"limit":"50"}
                            if before is not None: params["before_id"]=str(before)
                            response=client.get(page_path,params=params,headers=headers)
                            self.assertEqual(response.status_code,200,response.text)
                            self.assertEqual(response.headers.get("cache-control"),"no-store")
                            page=response.json()
                            remaining=[n for n in expected if before is None or n["id"]<before]
                            next_id=remaining[49]["id"] if len(remaining)>50 else None
                            self.assertEqual(page,{"user_id":uid,"total":len(visible),"unread":unread,
                                "count":len(expected),"mode":mode,"limit":50,"before_id":before,
                                "items":remaining[:50],"next_before_id":next_id})
                            actual+=page["items"]
                            if next_id is None: break
                            before=next_id
                        self.assertEqual(actual,expected)
                        self.assertEqual(len({n["id"] for n in actual}),len(actual))
                    empty=client.get(page_path,headers=headers,params={"before_id":"1"})
                    self.assertEqual(empty.status_code,200,empty.text)
                    self.assertEqual((empty.json()["items"],empty.json()["next_before_id"]),([],None))
                    foreign_id=next(n["id"] for n in notice_rows if n["user_id"]!=uid)
                    foreign=client.get(page_path,headers=headers,params={"before_id":str(foreign_id)})
                    self.assertEqual(foreign.status_code,200,foreign.text)
                    self.assertEqual(foreign.json()["items"],[n for n in visible if n["id"]<foreign_id][:25])
                    for query in ("?mode=all&mode=read","?mode=","?mode=bad","?limit=51","?limit=0",
                                  "?limit=2&limit=3","?before_id=0","?before_id=9007199254740992",
                                  "?before_id=1&before_id=2","?user_id=1","?store_id=2"):
                        self.assertEqual(client.get(page_path+query,headers=headers).status_code,422)
                with transaction(app.DB) as db:
                    self.assertEqual(app.rows(db,"SELECT id,user_id,message,created,read,stock_store_id FROM notifications ORDER BY id DESC"),notice_rows)
                with transaction(app.DB) as db:
                    self.assertEqual(app.rows(db,"SELECT id,user_id,read,stock_store_id FROM notifications ORDER BY id"),baseline)
                # Existing mark-all updates only the same authorized scope.
                self.assertEqual(client.post("/api/v1/notifications/read",headers=manager_headers,json={}).status_code,200)
                eligible=[n for n in baseline if n["user_id"]==manager and n["stock_store_id"] in (None,store)]
                self.assertEqual(client.get(summary_path,headers=manager_headers).json(),
                                 {"user_id":manager,"total":len(eligible),"unread":0})
                with transaction(app.DB) as db:
                    self.assertEqual(app.rows(db,"SELECT id,user_id,read,stock_store_id FROM notifications ORDER BY id"),
                                     [{**n,"read":1} if n in eligible else n for n in baseline])

                # Farmer history reads only the caller's orders, using the
                # existing restricted role and actual PostgreSQL PHT dates.
                history_path="/api/v1/orders/history"
                self.assertEqual(client.get(history_path).status_code,401)
                for h in (manager_headers,mh2,sh,ah):
                    self.assertEqual(client.get(history_path,headers=h).status_code,403)
                self.assertEqual(client.get(history_path,headers=fh).status_code,401)
                history_uid=client.get("/api/v1/me",headers=farmer_headers).json()["id"]
                history_status=("Submitted","Confirmed","Ready","Completed","Cancelled")
                with transaction(app.DB,True) as db:
                    foreign_uid=app.insert_id(db,"INSERT INTO users(name,email,hash,role) VALUES(?,?,?,'farmer')",
                        ("CI foreign history","ci-foreign-history@test.invalid","invalid fixture hash"))
                    foreign_store=report_stores[1]
                    listing_foreign=db.execute("SELECT id FROM listings WHERE store_id=? ORDER BY id LIMIT 1",
                                                (foreign_store,)).fetchone()["id"]
                    for i in range(45):
                        sid,lid=(store,listing) if i%2 else (foreign_store,listing_foreign)
                        status=history_status[i%len(history_status)]
                        created="2026-11-26T23:59:59+08:00" if i%2 else "2026-11-26T16:00:00+00:00"
                        oid=app.insert_id(db,"""INSERT INTO orders(store_id,farmer_id,status,fulfillment,payment_method,
                            payment_status,contact,address,total,created,updated,completed_at,notes)
                            VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                            (sid,history_uid if i<43 else foreign_uid,status,"Pickup","Cash","Unpaid","Private CI history","",
                             123,created,created,created if status=="Completed" else None,"CI isolated history fixture"))
                        db.execute("INSERT INTO order_lines(order_id,listing_id,name,sku,unit,qty,price) VALUES(?,?,?,?,?,1,123)",
                            (oid,lid,"CI history %_!","HISTORY-"+str(i),"bag"))
                legacy=client.get("/api/v1/orders",headers=farmer_headers).json()
                self.assertIsInstance(legacy,list)
                counts={s:sum(o["status"]==s for o in legacy) for s in history_status}
                counts["All"]=len(legacy)
                default={"status":"All","search":"","start":"","end":"","fulfillment":"","payment":""}
                def history_get(**params):
                    response=client.get(history_path,params=params,headers=farmer_headers)
                    self.assertEqual(response.status_code,200,response.text)
                    self.assertEqual(response.headers.get("cache-control"),"no-store")
                    return response.json()
                for number in range(1,(len(legacy)+9)//10+1):
                    self.assertEqual(history_get(page=number),{"farmer_id":history_uid,"total":len(legacy),"counts":counts,
                        "count":len(legacy),"page":number,"page_size":10,"filters":default,"items":legacy[(number-1)*10:number*10]})
                for day,created in (("2026-11-26","2026-11-26T23:59:59+08:00"),("2026-11-27","2026-11-26T16:00:00+00:00")):
                    filters={**default,"search":"CI history %_!","start":day,"end":day,"status":"Ready","fulfillment":"Pickup","payment":"Unpaid"}
                    expected=[o for o in legacy if o["notes"]=="CI isolated history fixture" and o["created"]==created and o["status"]=="Ready"]
                    self.assertEqual(history_get(**filters),{"farmer_id":history_uid,"total":len(legacy),"counts":counts,
                        "count":len(expected),"page":1,"page_size":10,"filters":filters,"items":expected[:10]})
                self.assertEqual(history_get(search="HISTORY-44")["count"],0)
                self.assertEqual(history_get(search="Private CI history")["count"],0)
                self.assertEqual(history_get(page=9007199254740991)["page"],max(1,(len(legacy)+9)//10))
                for q in ("?page=0","?status=Ready&status=All","?farmer_id=1","?store_id=1","?search=%00",
                          "?start=2026-11-27&end=2026-11-26"):
                    self.assertEqual(client.get(history_path+q,headers=farmer_headers).status_code,422)
                self.assertEqual(client.get("/api/v1/orders",headers=farmer_headers).json(),legacy)
                # Selected-order read works with the same restricted runtime
                # role. Own cross-store history remains permitted to a farmer;
                # managers/staff are store-scoped, and admin has no detail grant.
                main_order=next(o for o in legacy if o["store_id"]==store and o["notes"]=="CI isolated history fixture")
                neighbor_order=next(o for o in legacy if o["store_id"]==foreign_store and o["notes"]=="CI isolated history fixture")
                with transaction(app.DB) as db:
                    foreign_order=app.one(db,"SELECT * FROM orders WHERE farmer_id=? AND store_id=?",(foreign_uid,store))
                    foreign_order["lines"]=app.rows(db,"SELECT * FROM order_lines WHERE order_id=?",(foreign_order["id"],))
                    detail_snapshot={
                        t:app.rows(db,f"SELECT * FROM {t} ORDER BY id") for t in ("orders","order_lines","audit")}
                    detail_idempotency=app.rows(db,"SELECT * FROM idempotency ORDER BY user_id,operation,key")
                selected_path="/api/v1/orders/"
                for h,o in ((farmer_headers,main_order),(farmer_headers,neighbor_order),
                            (manager_headers,main_order),(sh,main_order),(manager_headers,foreign_order),
                            (mh2,neighbor_order)):
                    response=client.get(selected_path+str(o["id"]),headers=h)
                    self.assertEqual(response.status_code,200,response.text)
                    self.assertEqual(response.headers.get("cache-control"),"no-store")
                    self.assertEqual(response.json(),o)
                for h,o in ((farmer_headers,foreign_order),(manager_headers,neighbor_order),
                            (sh,neighbor_order),(mh2,main_order),(mh2,foreign_order)):
                    response=client.get(selected_path+str(o["id"]),headers=h)
                    missing=client.get(selected_path+"2147483647",headers=h)
                    self.assertEqual(response.status_code,404,response.text)
                    self.assertEqual(missing.status_code,404,missing.text)
                    self.assertEqual(response.json(),missing.json())
                    self.assertEqual(response.headers.get("cache-control"),"no-store")
                target=selected_path+str(main_order["id"])
                self.assertEqual(client.get(target,headers=ah).status_code,403)
                self.assertEqual(client.get(target,headers=fh).status_code,401)
                self.assertEqual(client.get(target).status_code,401)
                for ref in ("0","-1","01","1.0","1e0","2147483648","999999999999999999","bad"):
                    self.assertEqual(client.get(selected_path+ref,headers=farmer_headers).status_code,422,ref)
                for q in ("?farmer_id=1","?store_id=1","?id=1&id=2","?extra="):
                    self.assertEqual(client.get(target+q,headers=farmer_headers).status_code,422,q)
                with transaction(app.DB) as db:
                    for t,data in detail_snapshot.items():
                        self.assertEqual(app.rows(db,f"SELECT * FROM {t} ORDER BY id"),data)
                    self.assertEqual(app.rows(db,"SELECT * FROM idempotency ORDER BY user_id,operation,key"),detail_idempotency)


                # Store queue uses existing restricted grants and current-store
                # scope across all statuses, independent global counts, and
                # recorded manual-delivery events in the Philippine calendar.
                import datetime
                pht=datetime.timezone(datetime.timedelta(hours=8))
                queue_path="/api/v1/orders/queue"
                self.assertEqual(client.get(queue_path).status_code,401)
                self.assertEqual(client.get(queue_path,headers=fh).status_code,401)
                for h in (farmer_headers,ah):
                    self.assertEqual(client.get(queue_path,headers=h).status_code,403)
                today=datetime.datetime.now(pht).date()
                midnight=datetime.datetime.combine(today,datetime.time.min,tzinfo=pht)
                boundary_times=[(midnight+datetime.timedelta(seconds=offset)).astimezone(datetime.timezone.utc).isoformat()
                                for offset in (-1,0,1)]
                queue_ids={}
                with transaction(app.DB,True) as db:
                    for label,sid,lid,status,created in (
                        ("previous",store,listing,"Completed",boundary_times[0]),
                        ("today",store,listing,"Completed",boundary_times[1]),
                        ("ready",store,listing,"Ready",boundary_times[2]),
                        ("cancelled",store,listing,"Cancelled",boundary_times[2]),
                        ("foreign-ready",foreign_store,listing_foreign,"Ready",boundary_times[2]),
                        ("foreign-today",foreign_store,listing_foreign,"Completed",boundary_times[1]),
                    ):
                        oid=app.insert_id(db,"""INSERT INTO orders(store_id,farmer_id,status,fulfillment,payment_method,
                            payment_status,contact,address,total,created,updated,completed_at,notes)
                            VALUES(?,?,?,'Delivery','Bank transfer','Paid',?,?,?, ?,?,?,?)""",
                            (sid,foreign_uid,status,"CI-QUEUE-CONTACT %_! "+label,"CI-QUEUE-ADDRESS "+label,
                             123,created,created,created if status=="Completed" else None,"CI isolated queue fixture"))
                        queue_ids[label]=oid
                        db.execute("INSERT INTO order_lines(order_id,listing_id,name,sku,unit,qty,price) VALUES(?,?,?,?,?,1,123)",
                            (oid,lid,"CI-QUEUE-PRODUCT %_!", "QUEUE-"+label,"bag"))
                with transaction(app.DB) as db:
                    queue_snapshot={t:app.rows(db,f"SELECT * FROM {t} ORDER BY id")
                        for t in ("orders","order_lines","audit","movements","listings","notifications")}
                    queue_idempotency=app.rows(db,"SELECT * FROM idempotency ORDER BY user_id,operation,key")
                queue_rows={}
                for h,sid in ((manager_headers,store),(mh2,foreign_store)):
                    response=client.get("/api/v1/orders",headers=h)
                    self.assertEqual(response.status_code,200,response.text)
                    queue_rows[sid]=sorted(response.json(),key=lambda o:(history_status.index(o["status"]),-o["id"]))
                def pht_day(timestamp):
                    return datetime.datetime.fromisoformat(timestamp.replace("Z","+00:00")).astimezone(pht).date().isoformat()
                def assert_queue(headers,sid,selected,requested=1,**filters):
                    expected_filters={**default,**filters}
                    before=datetime.datetime.now(pht).date().isoformat()
                    response=client.get(queue_path,headers=headers,params={**filters,"page":requested})
                    after=datetime.datetime.now(pht).date().isoformat()
                    self.assertEqual(response.status_code,200,response.text)
                    self.assertEqual(response.headers.get("cache-control"),"no-store")
                    result=response.json()
                    self.assertIn(result["delivery"]["day"],(before,after))
                    all_rows=queue_rows[sid]
                    counts={s:sum(o["status"]==s for o in all_rows) for s in history_status}
                    counts["All"]=len(all_rows)
                    delivery={"ready":sum(o["fulfillment"]=="Delivery" and o["status"]=="Ready" for o in all_rows),
                              "completed_today":sum(o["fulfillment"]=="Delivery" and o["status"]=="Completed" and
                                pht_day(o["completed_at"])==result["delivery"]["day"] for o in all_rows),
                              "day":result["delivery"]["day"]}
                    page=min(requested,max(1,(len(selected)+9)//10))
                    self.assertEqual(result,{"store_id":sid,"total":len(all_rows),"counts":counts,"count":len(selected),
                        "page":page,"page_size":10,"filters":expected_filters,"items":selected[(page-1)*10:page*10],
                        "delivery":delivery})
                    return result
                for headers,sid in ((manager_headers,store),(sh,store),(mh2,foreign_store)):
                    all_rows=queue_rows[sid]
                    self.assertGreater(len(all_rows),10)
                    page_count=(len(all_rows)+9)//10
                    actual=[]
                    for page in range(1,page_count+1):
                        actual+=assert_queue(headers,sid,all_rows,page)["items"]
                    self.assertEqual(actual,all_rows)
                    self.assertEqual(len({o["id"] for o in actual}),len(all_rows))
                    self.assertEqual(assert_queue(headers,sid,all_rows,9007199254740991)["page"],page_count)
                    selected=[o for o in all_rows if o["status"]=="Ready" and o["fulfillment"]=="Delivery" and
                        o["payment_status"]=="Paid" and pht_day(o["created"])==today.isoformat() and
                        o["contact"].startswith("CI-QUEUE-CONTACT %_!")]
                    assert_queue(headers,sid,selected,status="Ready",fulfillment="Delivery",payment="Paid",
                        start=today.isoformat(),end=today.isoformat(),search="ci-queue-contact %_!")
                    for q in ("?page=0","?page=01","?page=9007199254740992","?status=Ready&status=All",
                              "?status=Dispatched","?fulfillment=Transit","?payment=Refunded","?store_id=1","?farmer_id=1",
                              "?search=%00","?start=2026-02-30","?start=2026-11-27&end=2026-11-26"):
                        self.assertEqual(client.get(queue_path+q,headers=headers).status_code,422,q)
                    # Address and notes are not part of the literal search.
                    assert_queue(headers,sid,[],search="CI-QUEUE-ADDRESS")
                    assert_queue(headers,sid,[],search="CI isolated queue fixture")
                for headers,sid,label in ((manager_headers,store,"today"),(mh2,foreign_store,"foreign-today")):
                    current=next(o for o in queue_rows[sid] if o["id"]==queue_ids[label])
                    assert_queue(headers,sid,[current],search=f"ORD-{current['id']:04d}")
                    assert_queue(headers,sid,[current],search="QUEUE-"+label)
                # A unique foreign contact cannot match even when the farmer
                # belongs to neither store; scope is the current staff store.
                assert_queue(manager_headers,store,[],search="CI-QUEUE-CONTACT %_! foreign-ready")
                assert_queue(mh2,foreign_store,[],search="CI-QUEUE-CONTACT %_! previous")
                with transaction(app.DB) as db:
                    for t,data in queue_snapshot.items():
                        self.assertEqual(app.rows(db,f"SELECT * FROM {t} ORDER BY id"),data)
                    self.assertEqual(app.rows(db,"SELECT * FROM idempotency ORDER BY user_id,operation,key"),queue_idempotency)



if __name__=="__main__": unittest.main()
