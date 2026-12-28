"""Security and negative-path regression tests. No external database is contacted."""
import csv
import io
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from fastapi import HTTPException
from fastapi.testclient import TestClient

import app
import database


class BackendConfiguration(unittest.TestCase):
    def test_default_is_supabase_and_missing_url_fails_closed(self):
        with patch.dict(os.environ, {}, clear=True):
            self.assertEqual(database.backend(), "supabase")
            with self.assertRaisesRegex(RuntimeError, "DATABASE_URL"):
                with database.transaction(Path("not-created.db")):
                    self.fail("A production connection without configuration must not fall back to SQLite")

    def test_sqlite_needs_explicit_nonproduction_setting(self):
        with patch.dict(os.environ, {"AGRIGROW_DB_BACKEND": "sqlite"}, clear=True):
            self.assertEqual(database.backend(), "sqlite")
        for key, value in (("VERCEL", "1"), ("AGRIGROW_ENV", "production")):
            with self.subTest(key=key), patch.dict(
                os.environ, {"AGRIGROW_DB_BACKEND": "sqlite", key: value}, clear=True
            ):
                with self.assertRaisesRegex(RuntimeError, "disabled in production"):
                    database.backend()

    def test_unknown_backend_is_rejected(self):
        with patch.dict(os.environ, {"AGRIGROW_DB_BACKEND": "invalid"}, clear=True):
            with self.assertRaisesRegex(RuntimeError, "must be supabase or sqlite"):
                database.backend()


class SecurityRegressions(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        cls.original_db = app.DB
        cls.env = patch.dict(os.environ, {"AGRIGROW_DB_BACKEND": "sqlite", "AGRIGROW_ENV": "test"})
        cls.env.start()
        cls.addClassCleanup(cls.env.stop)
        cls.addClassCleanup(cls.temp.cleanup)
        cls.addClassCleanup(setattr, app, "DB", cls.original_db)
        app.DB = Path(cls.temp.name) / "security.db"
        cls.client = TestClient(app.app, raise_server_exceptions=False)
        cls.client.__enter__()
        cls.addClassCleanup(cls.client.__exit__, None, None, None)
        with app.db(True) as c:
            farmer = app.one(c, "SELECT name,hash FROM users WHERE email=?", ("farmer@demo.test",))
            c.execute(
                "INSERT INTO users(name,email,hash,role) VALUES(?,?,?,?)",
                ("Second test farmer", "farmer2@demo.test", farmer["hash"], "farmer"),
            )
        cls.auth = {}
        for role in ("manager", "manager2", "farmer", "farmer2", "staff", "admin"):
            response = cls.client.post(
                "/api/v1/auth/sign-in",
                json={"email": role + "@demo.test", "password": "AgriDemo!2026"},
            )
            assert response.status_code == 200, response.text
            cls.auth[role] = {"Authorization": "Bearer " + response.json()["token"]}

    def get(self, path, role=None, **kwargs):
        return self.client.get("/api/v1" + path, headers=self.auth.get(role, {}), **kwargs)

    def post(self, path, role, body, key=None):
        headers = dict(self.auth.get(role, {}))
        if key is not None:
            headers["Idempotency-Key"] = key
        return self.client.post("/api/v1" + path, headers=headers, json=body)

    def stock(self, listing_id=1):
        return next(x for x in self.get("/inventory", "manager").json() if x["id"] == listing_id)

    def order_payload(self, listing_id=1, quantity=1):
        return {
            "store_id": 1,
            "lines": [{"listing_id": listing_id, "quantity": quantity,
                       "expected_unit_price": self.stock(listing_id)["price"]}],
            "contact": "Security fixture",
            "fulfillment": "Pickup",
            "payment_method": "Cash",
        }

    def assert_client_error(self, response, context=""):
        self.assertGreaterEqual(response.status_code, 400, context + " " + response.text)
        self.assertLess(response.status_code, 500, context + " " + response.text)

    def test_stock_transition_notices_are_transactional_and_scope_bound(self):
        sku = "QA-TRANSITION-NOTICE"
        listing = self.post("/listings", "manager", {"sku":sku,"name":"ORD-123 synthetic stock",
            "category":"Seeds","unit":"bag","price":100,"threshold":3})
        self.assertEqual(listing.status_code,200,listing.text)
        lid=listing.json()["id"]
        def inbox(role):
            r=self.get("/notifications",role)
            self.assertEqual(r.status_code,200,r.text)
            return [n for n in r.json() if sku in n["message"]]
        def check(count):
            for role in ("manager","staff"):
                notices=inbox(role)
                self.assertEqual(len(notices),count,role)
                self.assertTrue(all(n["kind"]=="stock_alert" and n["store_id"]==1 for n in notices))
            for role in ("manager2","farmer","farmer2","admin"):
                self.assertEqual(inbox(role),[],role)
        def adjust(delta,key):
            r=self.post(f"/inventory/{lid}/adjust","manager",{"delta":delta,"reason":"QA notice transition"},key)
            self.assertEqual(r.status_code,200,r.text)
        check(1)
        self.assertIn("Out of stock",inbox("staff")[0]["message"])
        adjust(10,"notice-open")
        check(1)
        adjust(-7,"notice-low")
        adjust(-7,"notice-low")
        check(2)
        self.assertIn("Low stock; 3 bag available",inbox("staff")[0]["message"])
        adjust(-3,"notice-zero")
        adjust(-3,"notice-zero")
        check(3)
        self.assertEqual(self.post(f"/inventory/{lid}/adjust","manager",{"delta":-1,"reason":"invalid"},"notice-invalid").status_code,409)
        check(3)
        adjust(1,"notice-partial-recovery")
        adjust(9,"notice-recovered")
        check(3)
        order=self.post("/orders","farmer",self.order_payload(lid,7),"notice-order")
        self.assertEqual(order.status_code,200,order.text)
        self.assertEqual(self.post("/orders","farmer",self.order_payload(lid,7),"notice-order").json(),order.json())
        check(4)
        self.assertEqual(self.post(f"/orders/{order.json()['id']}/cancel","farmer",{"reason":"QA cancellation"},"notice-cancel").status_code,200)
        check(4)
        for patch,count in (({"threshold":12},5),({"threshold":12},5),({"active":0},5),({"active":1},6)):
            response=self.client.patch(f"/api/v1/listings/{lid}",headers=self.auth["manager"],json=patch)
            self.assertEqual(response.status_code,200,response.text)
            check(count)
        ids=[n["id"] for n in inbox("staff")]
        with app.db(True) as c:
            c.execute("UPDATE users SET store_id=2 WHERE email='staff@demo.test'")
        try:
            self.assertEqual(inbox("staff"),[])
            self.assertEqual(self.post("/notifications/read","staff",{}).status_code,200)
            with app.db() as c:
                self.assertTrue(all(app.one(c,"SELECT read FROM notifications WHERE id=?",(id,))["read"]==0 for id in ids))
        finally:
            with app.db(True) as c:
                c.execute("UPDATE users SET store_id=1 WHERE email='staff@demo.test'")
        self.assertEqual(self.post("/notifications/read","staff",{}).status_code,200)
        self.assertTrue(all(n["read"]==1 for n in inbox("staff")))
        self.assertTrue(all(n["read"]==0 for n in inbox("manager")))

    def test_config_and_health_do_not_expose_secrets(self):
        secret_uri = "postgresql://synthetic:user-secret@example.invalid/db"
        with patch.dict(os.environ, {"DATABASE_URL": secret_uri}):
            config = self.get("/config")
            self.assertEqual(config.status_code, 200)
            self.assertTrue(config.json()["demo"])
            self.assertNotIn("user-secret", config.text)
            self.assertNotIn("DATABASE_URL", config.text)
            self.assertEqual(set(config.json()), {"demo", "database"})
            health = self.get("/health")
            self.assertEqual(health.status_code, 200)
            self.assertEqual(health.json()["status"], "ok")
            self.assertNotIn("user-secret", health.text)

    def test_private_endpoints_require_login_and_never_return_credentials(self):
        for path in ("/me", "/orders", "/listings", "/purchase-orders", "/reports",
                     "/reports/export", "/audit", "/admin/users", "/notifications"):
            with self.subTest(path=path):
                self.assertEqual(self.get(path).status_code, 401)
        for path, role in (("/me", "manager"), ("/admin/users", "admin"), ("/staff", "manager")):
            with self.subTest(path=path):
                result = self.get(path, role)
                self.assertEqual(result.status_code, 200)
                self.assertNotIn('"hash"', result.text)
                self.assertNotIn('"session"', result.text)
                self.assertNotIn('"password"', result.text)
                self.assertNotIn('"token"', result.text)

    def test_disabled_store_blocks_new_and_existing_sessions(self):
        with app.db(True) as c:
            c.execute("UPDATE stores SET active=0 WHERE id=2")
        try:
            existing = self.get("/inventory", "manager2")
            self.assertEqual(existing.status_code, 401)
            login = self.client.post(
                "/api/v1/auth/sign-in",
                json={"email": "manager2@demo.test", "password": "AgriDemo!2026"},
            )
            self.assertEqual(login.status_code, 401)
            listings = self.get("/listings", "farmer").json()
            self.assertTrue(all(x["store_id"] != 2 for x in listings))
        finally:
            with app.db(True) as c:
                c.execute("UPDATE stores SET active=1 WHERE id=2")

    def test_cross_tenant_mutation_isolation(self):
        before = self.stock()
        response = self.post("/inventory/1/adjust", "manager2",
                             {"delta": 10, "reason": "must not apply"}, "wrong-tenant")
        self.assertEqual(response.status_code, 404)
        response = self.client.patch(
            "/api/v1/listings/1", headers=self.auth["manager2"], json={"price": 1}
        )
        self.assertEqual(response.status_code, 404)
        self.assertEqual(self.stock()["price"], before["price"])
        self.assertEqual(self.stock()["on_hand"], before["on_hand"])
        order = self.post("/orders", "farmer", self.order_payload(), "tenant-order")
        self.assertEqual(order.status_code, 200, order.text)
        order_id = order.json()["id"]
        self.assertEqual(
            self.post(f"/orders/{order_id}/cancel", "farmer2",
                      {"reason": "foreign owner"}, "foreign-owner").status_code,
            404,
        )
        self.assertEqual(
            self.post(f"/orders/{order_id}/confirm", "manager2", {}, "foreign-store").status_code,
            404,
        )
        self.assertEqual(
            self.post(f"/orders/{order_id}/cancel", "farmer",
                      {"reason": "cleanup"}, "tenant-cleanup").status_code,
            200,
        )
        self.assertEqual(
            self.post("/purchase-orders", "manager2",
                      {"supplier_id": 1, "listing_id": 7, "qty": 1, "cost": 10, "eta": "2027-01-03"}).status_code,
            404,
        )

    def test_malformed_purchase_ids_are_client_errors(self):
        payload = {"supplier_id": 1, "listing_id": 1, "qty": 1, "cost": 1000, "eta": "2027-01-03"}
        for field in ("supplier_id", "listing_id"):
            for value in ([], {}, True, 2**100):
                with self.subTest(field=field, value=value):
                    response = self.post("/purchase-orders", "manager", {**payload, field: value})
                    self.assert_client_error(response, f"{field}={value!r}")

    def test_purchase_draft_rechecks_active_scoped_sources(self):
        # These fixtures live only in this class's disposable SQLite database.
        # Real manager requests create the draft, then deactivate its previously
        # selected product. A stale new draft must not write ANY business rows.
        with app.db(True) as c:
            sid, foreign_sid = [
                app.insert_id(c, "INSERT INTO suppliers(store_id,name,contact,lead_days) VALUES(?,?,?,?)",
                              (store, f"QA draft supplier {store}", "", 2))
                for store in (1, 2)
            ]
            lid, foreign_lid = [
                app.insert_id(c, "INSERT INTO listings(store_id,sku,name,category,unit,price,on_hand) VALUES(?,?,?,?,?,?,?)",
                              (store, "QA-DRAFT-RECHECK", f"QA draft product {store}", "Seeds", "bag", 500, 0))
                for store in (1, 2)
            ]

        request_key = "qa-keyed-draft-create"
        with app.db(True) as c:
            uid = app.insert_id(c, "INSERT INTO users(name,email,hash,role,store_id) VALUES(?,?,?,?,?)",
                                ("QA keyed draft actor", "qa-keyed-draft@demo.test", app.password("QA-only-password-2026"), "manager", 1))

        def cleanup():
            with app.db(True) as c:
                ids = [r["id"] for r in app.rows(c, "SELECT id FROM pos WHERE supplier_id IN (?,?) OR listing_id IN (?,?)",
                                                  (sid, foreign_sid, lid, foreign_lid))]
                for id_ in ids:
                    c.execute("DELETE FROM receipts WHERE po_id=?", (id_,))
                    c.execute("DELETE FROM audit WHERE entity='PO' AND ref=?", (id_,))
                    c.execute("DELETE FROM pos WHERE id=?", (id_,))
                c.execute("DELETE FROM idempotency WHERE key IN (?,?,?,?,?)",
                          ("qa-draft-recheck-history", request_key, "qa-keyed-draft-unavailable",
                           "qa-keyed-approve", "qa-keyed-approve-partial"))
                c.execute("DELETE FROM sessions WHERE user_id=?", (uid,))
                c.execute("DELETE FROM notifications WHERE user_id=?", (uid,))
                c.execute("DELETE FROM users WHERE id=?", (uid,))
                c.execute("DELETE FROM movements WHERE listing_id IN (?,?)", (lid, foreign_lid))
                c.execute("DELETE FROM audit WHERE entity='Listing' AND ref IN (?,?)", (lid, foreign_lid))
                c.execute("DELETE FROM audit WHERE entity='Supplier' AND ref IN (?,?)", (sid, foreign_sid))
                c.execute("DELETE FROM listings WHERE id IN (?,?)", (lid, foreign_lid))
                c.execute("DELETE FROM suppliers WHERE id IN (?,?)", (sid, foreign_sid))
        self.addCleanup(cleanup)

        def snapshot():
            with app.db() as c:
                return {table: app.rows(c, f"SELECT * FROM {table} ORDER BY id")
                        for table in ("pos", "audit", "receipts", "movements", "listings", "suppliers")} | {
                    "idempotency": app.rows(c, "SELECT * FROM idempotency ORDER BY user_id,operation,key")}

        payload = {"supplier_id": sid, "listing_id": lid, "qty": 2, "cost": 25, "eta": "2027-03-01"}
        logged = self.login("qa-keyed-draft@demo.test")
        self.assertEqual(logged.status_code, 200, logged.text)
        actor_headers = {"Authorization": "Bearer " + logged.json()["token"]}
        def keyed(data=payload, key=request_key, headers=actor_headers):
            return self.client.post("/api/v1/purchase-orders", headers={**headers,"Idempotency-Key":key}, json=data)

        before = snapshot()
        for bad_key in ("", " ", "x"*151):
            self.assertEqual(keyed(key=bad_key).status_code, 422)
        self.assertEqual(snapshot(), before)
        # Simultaneous identical requests must converge on exactly one durable
        # Draft acknowledgement and one audit/idempotency row.
        from concurrent.futures import ThreadPoolExecutor
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda _: keyed(), range(2)))
        for result in results:
            self.assertEqual(result.status_code, 200, result.text)
        created = results[0]
        self.assertEqual(results[1].json(), created.json())
        after = snapshot()
        for table in ("receipts", "movements", "listings", "suppliers"):
            self.assertEqual(after[table], before[table])
        for table in ("pos", "audit", "idempotency"):
            self.assertEqual(len(after[table]), len(before[table])+1, table)
        self.assertEqual((after["audit"][-1]["entity"], after["audit"][-1]["ref"], after["audit"][-1]["action"]),
                         ("PO", created.json()["id"], "Drafted"))
        stored = next(r for r in after["idempotency"] if r["user_id"] == uid and r["key"] == request_key)
        import json
        self.assertEqual(json.loads(stored["response"]), created.json())
        history_path = f"/purchase-orders/{created.json()['id']}"
        # Reordering request fields must not invalidate the canonical fingerprint.
        self.assertEqual(keyed(dict(reversed(list(payload.items())))).json(), created.json())
        self.assertEqual(keyed({**payload, "eta":" 2027-03-01 "}).json(), created.json())
        changed = (("supplier_id", foreign_sid), ("listing_id", foreign_lid), ("qty", 3),
                   ("cost", 26), ("eta", "2027-03-02"))
        for field, value in changed:
            response = keyed({**payload, field:value})
            self.assertEqual(response.status_code, 409, response.text)
            self.assertNotIn("cost", response.json())
        for role, status in ((None,401),("staff",403),("farmer",403),("admin",403)):
            response = self.post("/purchase-orders", role, payload, request_key)
            self.assertEqual(response.status_code, status, response.text)
            self.assertNotIn("cost", response.json())
        self.assertEqual(snapshot(), after)

        # The same key is independently scoped to a different authorised
        # actor; a foreign request cannot replay this actor's cached payload.
        self.assertEqual(self.post("/purchase-orders", "manager2", payload, request_key).status_code, 404)
        self.assertEqual(snapshot(), after)
        actor2 = self.post("/purchase-orders", "manager2", {**payload,"supplier_id":foreign_sid,"listing_id":foreign_lid}, request_key)
        self.assertEqual(actor2.status_code, 200, actor2.text)
        self.assertNotEqual(actor2.json()["id"], created.json()["id"])

        def denied(status, data=payload):
            baseline = snapshot()
            response = keyed(data)
            self.assertEqual(response.status_code, status, response.text)
            self.assertNotIn("cost", response.json())
            self.assertEqual(snapshot(), baseline)

        with app.db(True) as c:
            c.execute("UPDATE users SET role='staff' WHERE id=?", (uid,))
        denied(403)
        with app.db(True) as c:
            c.execute("UPDATE users SET role='manager',store_id=2 WHERE id=?", (uid,))
        denied(409)
        denied(409, {**payload,"supplier_id":foreign_sid,"listing_id":foreign_lid})
        with app.db(True) as c:
            c.execute("UPDATE users SET store_id=1,active=0 WHERE id=?", (uid,))
        denied(401)
        with app.db(True) as c:
            c.execute("UPDATE users SET active=1 WHERE id=?", (uid,))
        self.assertEqual(keyed().json(), created.json())
        initial = self.get(history_path, "manager").json()
        self.assertEqual((initial["supplier_id"], initial["listing_id"], initial["status"], initial["received"]),
                         (sid, lid, "Draft", 0))

        def reject(role, data, expected=404):
            before = snapshot()
            rejected = self.post("/purchase-orders", role, data)
            self.assertEqual(rejected.status_code, expected, rejected.text)
            if expected == 404:
                self.assertEqual(rejected.json(), {"detail": "Active supplier or product unavailable. Refresh draft data."})
            self.assertEqual(snapshot(), before)

        for role, code in ((None, 401), ("staff", 403), ("farmer", 403), ("admin", 403), ("manager2", 404)):
            with self.subTest(role=role):
                reject(role, payload, code)
        for field, value in (("supplier_id", foreign_sid), ("listing_id", foreign_lid),
                             ("supplier_id", 2147483647), ("listing_id", 2147483647)):
            with self.subTest(field=field, value=value):
                reject("manager", {**payload, field: value})

        deactivated = self.client.patch(f"/api/v1/listings/{lid}", headers=self.auth["manager"], json={"active": 0})
        self.assertEqual((deactivated.status_code, deactivated.json()["active"]), (200, 0))
        self.assertEqual(self.stock(lid)["active"], 0)
        reject("manager", payload)
        unchanged = snapshot()
        unavailable = keyed(key="qa-keyed-draft-unavailable")
        self.assertEqual(unavailable.status_code, 404, unavailable.text)
        self.assertEqual(keyed().json(), created.json())
        self.assertEqual(snapshot(), unchanged)
        self.assertEqual(self.get(history_path, "manager").json(), initial)

        # A stale product selection cannot create another draft, but original
        # orders and their receipt history must retain the existing workflow.
        approval_key = "qa-keyed-approve"
        def approve_keyed(key=approval_key, path=history_path, headers=actor_headers):
            return self.client.post("/api/v1" + path + "/approve",
                                    headers={**headers, "Idempotency-Key": key}, json={})

        before = snapshot()
        for bad_key in ("", " ", "x"*151):
            self.assertEqual(approve_keyed(key=bad_key).status_code, 422)
        self.assertEqual(snapshot(), before)
        with ThreadPoolExecutor(max_workers=2) as pool:
            approvals = list(pool.map(lambda _: approve_keyed(), range(2)))
        for response in approvals:
            self.assertEqual(response.status_code, 200, response.text)
        approved = approvals[0]
        self.assertEqual(approvals[1].json(), approved.json())
        self.assertEqual((approved.json()["status"], approved.json()["received"]), ("Approved", 0))
        after = snapshot()
        for table in ("receipts", "movements", "listings", "suppliers"):
            self.assertEqual(after[table], before[table])
        self.assertEqual(len(after["pos"]), len(before["pos"]))
        self.assertEqual(after["pos"], [
            {**r, "status": "Approved"} if r["id"] == created.json()["id"] else r
            for r in before["pos"]
        ])
        for table in ("audit", "idempotency"):
            self.assertEqual(len(after[table]), len(before[table])+1, table)
        self.assertEqual((after["audit"][-1]["entity"], after["audit"][-1]["ref"], after["audit"][-1]["action"]),
                         ("PO", created.json()["id"], "Approved"))
        stored = next(r for r in after["idempotency"] if r["user_id"] == uid and r["key"] == approval_key)
        self.assertEqual(json.loads(stored["response"]), approved.json())

        def deny_approval(response, expected):
            self.assertEqual(response.status_code, expected, response.text)
            self.assertNotIn("cost", response.json())

        for role, code in ((None,401),("staff",403),("farmer",403),("admin",403),("manager2",404)):
            deny_approval(self.post(history_path + "/approve", role, {}, approval_key), code)
        deny_approval(approve_keyed(key="qa-approve-new-after-success"), 409)
        deny_approval(self.post(history_path + "/approve", "manager", {}), 409)
        foreign_path = f"/purchase-orders/{actor2.json()['id']}"
        deny_approval(approve_keyed(path=foreign_path), 404)
        self.assertEqual(approve_keyed().json(), approved.json())
        self.assertEqual(snapshot(), after)

        # Even a previously successful request must be denied after a
        # role/tenant/activation change before the cached response is exposed.
        with app.db(True) as c:
            c.execute("UPDATE users SET role='staff' WHERE id=?", (uid,))
        deny_approval(approve_keyed(), 403)
        with app.db(True) as c:
            c.execute("UPDATE users SET role='manager',store_id=2 WHERE id=?", (uid,))
        deny_approval(approve_keyed(), 404)
        deny_approval(approve_keyed(path=foreign_path), 409)
        with app.db(True) as c:
            c.execute("UPDATE users SET store_id=1,active=0 WHERE id=?", (uid,))
        deny_approval(approve_keyed(), 401)
        with app.db(True) as c:
            c.execute("UPDATE users SET active=1 WHERE id=?", (uid,))
            c.execute("UPDATE stores SET active=0 WHERE id=1")
        try:
            deny_approval(approve_keyed(), 401)
        finally:
            with app.db(True) as c:
                c.execute("UPDATE stores SET active=1 WHERE id=1")
        # Store-scoped identity also includes immutable draft fields, not
        # just the URL. Simulate a historical data correction locally.
        with app.db(True) as c:
            c.execute("UPDATE pos SET cost=26 WHERE id=?", (created.json()["id"],))
        try:
            deny_approval(approve_keyed(), 409)
        finally:
            with app.db(True) as c:
                c.execute("UPDATE pos SET cost=25 WHERE id=?", (created.json()["id"],))
        self.assertEqual(snapshot(), after)

        partial = self.post(history_path + "/receipts", "staff", {"accepted": 1}, "qa-keyed-approve-partial")
        self.assertEqual(partial.status_code, 200, partial.text)
        self.assertEqual((partial.json()["status"], partial.json()["received"]), ("Partial", 1))
        unchanged = snapshot()
        self.assertEqual(approve_keyed().json(), approved.json())
        self.assertEqual(snapshot(), unchanged)
        received = self.post(history_path + "/receipts", "staff", {"accepted": 1}, "qa-draft-recheck-history")
        self.assertEqual(received.status_code, 200, received.text)
        self.assertEqual((received.json()["status"], received.json()["received"]), ("Received", 2))
        self.assertEqual((self.stock(lid)["active"], self.stock(lid)["on_hand"]), (0, 2))
        historical = self.get(history_path, "manager").json()
        self.assertTrue(historical["history_reconciled"])
        self.assertEqual((historical["listing_id"], historical["qty"], historical["received"]), (lid, 2, 2))
        unchanged = snapshot()
        self.assertEqual(approve_keyed().json(), approved.json())
        deny_approval(approve_keyed(key="qa-approve-new-after-success"), 409)
        self.assertEqual(snapshot(), unchanged)
        reject("manager", payload)
        unchanged = snapshot()
        self.assertEqual(keyed().json(), created.json())
        self.assertEqual(snapshot(), unchanged)

        # Reactivate the product: an inactive supplier must still independently
        # block new purchases. Restore the supplier, then create at zero cost.
        reactivated = self.client.patch(f"/api/v1/listings/{lid}", headers=self.auth["manager"], json={"active": 1})
        self.assertEqual((reactivated.status_code, reactivated.json()["active"]), (200, 1))
        supplier = next(s for s in self.get("/suppliers", "manager").json() if s["id"] == sid)
        source = {k: supplier[k] for k in ("name", "contact", "lead_days", "active")}
        inactive = {**source, "active": 0}
        supplier_path = f"/api/v1/suppliers/{sid}"
        response = self.client.patch(supplier_path, headers=self.auth["manager"], json={**inactive, "expected": source})
        self.assertEqual(response.status_code, 200, response.text)
        reject("manager", payload)
        unchanged = snapshot()
        self.assertEqual(keyed().json(), created.json())
        self.assertEqual(keyed(key="qa-keyed-draft-unavailable").status_code, 404)
        self.assertEqual(snapshot(), unchanged)
        response = self.client.patch(supplier_path, headers=self.auth["manager"], json={**source, "expected": inactive})
        self.assertEqual(response.status_code, 200, response.text)
        before = snapshot()
        valid = self.post("/purchase-orders", "manager", {**payload, "cost": 0})
        self.assertEqual(valid.status_code, 200, valid.text)
        self.assertEqual((valid.json()["listing_id"], valid.json()["cost"], valid.json()["status"], valid.json()["received"]),
                         (lid, 0, "Draft", 0))
        after = snapshot()
        for table in ("receipts", "movements", "listings", "suppliers", "idempotency"):
            self.assertEqual(after[table], before[table])
        self.assertEqual(after["pos"][:-1], before["pos"])
        self.assertEqual(len(after["pos"]), len(before["pos"]) + 1)
        self.assertEqual(after["audit"][:-1], before["audit"])
        self.assertEqual((after["audit"][-1]["entity"], after["audit"][-1]["ref"], after["audit"][-1]["action"]),
                         ("PO", valid.json()["id"], "Drafted"))
        self.assertEqual(self.get(history_path, "manager").json(), historical)
        # Failed requests do not reserve a key. After repairing sources the
        # same unused key permits one fresh Draft and no stock mutation.
        fresh = keyed(key="qa-keyed-draft-unavailable")
        self.assertEqual(fresh.status_code, 200, fresh.text)
        self.assertNotEqual(fresh.json()["id"], created.json()["id"])
        final = snapshot()
        self.assertEqual(keyed(key="qa-keyed-draft-unavailable").json(), fresh.json())
        self.assertEqual(snapshot(), final)
        # Same-store key reuse on a different purchase is a conflict, not an
        # approval or replay. The unkeyed API remains compatible on a new PO.
        valid_path = f"/purchase-orders/{valid.json()['id']}"
        deny_approval(approve_keyed(path=valid_path), 409)
        self.assertEqual(snapshot(), final)
        legacy = self.post(valid_path + "/approve", "manager", {})
        self.assertEqual((legacy.status_code, legacy.json()["status"]), (200, "Approved"))
        unchanged = snapshot()
        self.assertEqual(unchanged["idempotency"], final["idempotency"])
        deny_approval(self.post(valid_path + "/approve", "manager", {}), 409)
        # A different actor's same key is independent and may approve their
        # own store's draft, never retrieving this actor's acknowledgement.
        foreign_approval = self.post(foreign_path + "/approve", "manager2", {}, approval_key)
        self.assertEqual(foreign_approval.status_code, 200, foreign_approval.text)
        self.assertEqual(foreign_approval.json()["id"], actor2.json()["id"])
        self.assertEqual(approve_keyed().json(), approved.json())
        revoked = self.client.post("/api/v1/auth/sign-out", headers=actor_headers)
        self.assertEqual(revoked.status_code, 200, revoked.text)
        unchanged = snapshot()
        deny_approval(approve_keyed(), 401)
        self.assertEqual(snapshot(), unchanged)

    def test_purchase_receipt_detail_validation_reconciliation_and_replay_scope(self):
        before = self.stock()["on_hand"]
        payload = {"supplier_id": 1, "listing_id": 1, "qty": 5, "cost": 12345, "eta": "2027-01-03"}
        created = self.post("/purchase-orders", "manager", payload)
        self.assertEqual(created.status_code, 200, created.text)
        path = f"/purchase-orders/{created.json()['id']}"
        self.assertEqual(self.post(path+"/approve", "manager", {}).status_code, 200)
        for role, status in ((None,401),("farmer",403),("admin",403),("manager2",404)):
            self.assertEqual(self.get(path, role).status_code, status)
            self.assertEqual(self.post(path+"/receipts", role, {"accepted":1}, "denied-po").status_code, status)
        initial = self.get(path, "staff").json()
        self.assertNotIn("cost", initial)
        self.assertEqual(initial["receipt_history"], [])
        self.assertEqual(initial["outstanding"], 5)
        self.assertTrue(initial["history_reconciled"])
        valid = {"accepted":2,"rejected":1,"lot":"Test lot","expiry":"2027-02-01","reason":"Damaged"}
        for field, value in (( "lot", {}), ("lot", "x"*501), ("expiry", None),
                             ("expiry","2027-02-30"), ("expiry","February 2027"),
                             ("reason",[]), ("reason",""), ("reason","x"*501)):
            with self.subTest(field=field, value=value):
                r = self.post(path+"/receipts","manager",{**valid,field:value},"receipt-validation")
                self.assertEqual(r.status_code,422,r.text)
        for field, value in (("lot",None),("reason",{}),("reason","x"*501)):
            r = self.post(path+"/receipts","manager",{"accepted":1,field:value},"receipt-validation")
            self.assertEqual(r.status_code,422,r.text)
        self.assertEqual(self.stock()["on_hand"], before)
        self.assertEqual(self.get(path,"manager").json()["receipt_history"], [])
        with app.db() as c:
            self.assertIsNone(c.execute("SELECT 1 FROM idempotency WHERE key=?",("receipt-validation",)).fetchone())
        # Use a distinct synthetic actor so scope changes cannot affect other tests.
        new = self.provision("manager","receipt-scope@demo.test",1)
        self.assertEqual(new.status_code,200,new.text)
        uid = new.json()["id"]
        login = self.login("receipt-scope@demo.test")
        self.assertEqual(login.status_code,200,login.text)
        headers = {"Authorization":"Bearer "+login.json()["token"],"Idempotency-Key":"receipt-first"}
        def receipt():
            return self.client.post("/api/v1"+path+"/receipts",headers=headers,json=valid)
        first = receipt()
        self.assertEqual(first.status_code,200,first.text)
        self.assertEqual(receipt().json(),first.json())
        ref = first.json()["receipt_id"]
        self.assertEqual(first.json()["outstanding"],3)
        self.assertEqual(first.json()["cost"],12345)
        self.assertEqual(self.stock()["on_hand"],before+2)
        # A fresh authentication after a role change must redact old cached costs.
        with app.db(True) as c:
            c.execute("UPDATE users SET role='staff' WHERE id=?",(uid,))
        self.assertEqual(receipt().status_code,200)
        self.assertNotIn("cost",receipt().json())
        with app.db(True) as c:
            c.execute("UPDATE users SET store_id=2 WHERE id=?",(uid,))
        self.assertEqual(receipt().status_code,404)
        detail = self.get(path,"staff").json()
        self.assertNotIn("cost",detail)
        self.assertEqual(detail["rejected_total"],1)
        self.assertEqual(detail["received"],2)
        self.assertEqual(len(detail["receipt_history"]),1)
        self.assertEqual(detail["receipt_history"][0]["id"],ref)
        self.assertEqual(detail["receipt_history"][0]["lot"],"Test lot")
        self.assertEqual(detail["receipt_history"][0]["expiry"],"2027-02-01")
        ledger = self.get("/inventory/1/movements","staff").json()
        self.assertEqual([m["delta"] for m in ledger if m["source"]==f"REC-{ref}"],[2])
        second = self.post(path+"/receipts","staff",{"accepted":3},"receipt-second")
        self.assertEqual(second.status_code,200,second.text)
        self.assertNotIn("cost",second.json())
        self.assertEqual(self.post(path+"/receipts","staff",{"accepted":1},"receipt-second").status_code,409)
        self.assertEqual(self.post(path+"/receipts","staff",{"accepted":1},"receipt-over").status_code,409)
        final = self.get(path,"manager").json()
        self.assertEqual((final["status"],final["received"],final["outstanding"],final["rejected_total"]),("Received",5,0,1))
        self.assertTrue(final["history_reconciled"])
        self.assertEqual(len(final["receipt_history"]),2)
        self.assertEqual(self.stock()["on_hand"],before+5)
        # Listing-level history is a read-only, minimum-field register.
        lots = "/inventory/1/receipt-lots"
        second_id = second.json()["receipt_id"]
        for role,status in ((None,401),("farmer",403),("admin",403),("manager2",404)):
            self.assertEqual(self.get(lots,role).status_code,status)
        for query in ("limit=0","limit=51","limit=01","before_id=0","before_id=9007199254740992",
                      "expiry_through=2027-02-30","expiry_through=","limit=1&limit=2","store_id=2"):
            self.assertEqual(self.get(lots+"?"+query,"staff").status_code,422,query)
        first_page=self.get(lots+"?limit=1","staff").json()
        self.assertEqual(first_page,self.get(lots+"?limit=1","manager").json())
        self.assertEqual(first_page["next_before_id"],second_id)
        self.assertEqual(first_page["items"][0]["id"],second_id)
        self.assertEqual(first_page["items"][0]["expiry"],"")
        second_page=self.get(lots+f"?limit=1&before_id={second_id}","staff").json()
        self.assertEqual(second_page["items"][0]["id"],ref)
        record=second_page["items"][0]
        self.assertEqual(set(record),{"id","po_id","store_id","listing_id","accepted","rejected","lot","expiry","created"})
        self.assertEqual((record["po_id"],record["store_id"],record["listing_id"],record["accepted"],record["rejected"],record["lot"],record["expiry"]),
                         (created.json()["id"],1,1,2,1,"Test lot","2027-02-01"))
        filtered=self.get(lots+"?limit=1&expiry_through=2027-02-01","staff").json()
        self.assertEqual(filtered["items"][0],record)
        earlier=self.get(lots+"?expiry_through=2027-01-31","staff").json()
        self.assertNotIn(ref,[x["id"] for x in earlier["items"]])
        self.assertEqual(self.stock()["on_hand"],before+5)
        self.assertEqual(self.get(path,"manager").json(),final)

    def test_malformed_order_inputs_leave_reservations_unchanged(self):
        before = self.stock()
        for field, value in (("quantity", True), ("quantity", 0), ("quantity", -1),
                             ("quantity", 1.5), ("quantity", 2**100), ("listing_id", {})):
            payload = self.order_payload()
            payload["lines"][0][field] = value
            with self.subTest(field=field, value=value):
                response = self.post("/orders", "farmer", payload, "malformed-order")
                self.assert_client_error(response)
        self.assertEqual(self.stock()["available"], before["available"])

    def test_reports_role_date_and_tenant_filter(self):
        self.assertEqual(self.get("/reports", "farmer").status_code, 403)
        self.assertEqual(self.get("/reports/export", "staff").status_code, 403)
        for params in ({"start": "not-a-date"}, {"start": "2027-01-01", "end": "2026-01-01"},
                       {"start": "20260101"}, {"start": "2026-W01-1"}):
            with self.subTest(params=params):
                self.assertEqual(self.get("/reports", "manager", params=params).status_code, 422)
        manager2 = self.get("/reports", "manager2").json()
        self.assertEqual(manager2["sales"], 0)
        allowed_ids = {x["id"] for x in self.get("/inventory", "manager2").json()}
        self.assertTrue(all(x["id"] in allowed_ids for x in manager2["inventory"]))
        self.assertEqual(self.get("/reports/export", "manager2").text.strip(), "Date,Net sales PHP,Units")

    def test_admin_report_store_filter_and_csv_are_scoped(self):
        # Isolated synthetic stores/category/date: no dependency on demo totals
        # or on mutations by other test cases. Inactive stores retain history.
        category = "QA report scope"
        day = "2041-04-03"
        timestamp = day + "T09:00:00+00:00"
        with app.db(True) as c:
            farmer = app.one(c, "SELECT id FROM users WHERE email=?", ("farmer@demo.test",))["id"]
            stores = []
            listings = []
            for index, (active, stock, ordered, received, status, qty, price, returned) in enumerate((
                (0, 2, 4, 2, "Partial", 3, 100, 1),
                (1, 8, 7, 0, "Approved", 4, 200, 0),
            )):
                sid = app.insert_id(c, "INSERT INTO stores(name,location,active) VALUES(?,?,?)",
                                    (f"QA report store {index}", "Synthetic", active))
                lid = app.insert_id(c, "INSERT INTO listings(store_id,sku,name,category,unit,price,on_hand,threshold) VALUES(?,?,?,?,?,?,?,?)",
                                    (sid, "RPT-A", "Scoped report listing", category, "bag", price, stock, 3))
                supplier = app.insert_id(c, "INSERT INTO suppliers(store_id,name,contact,lead_days) VALUES(?,?,?,?)",
                                         (sid, "QA report supplier", "", 2))
                c.execute("INSERT INTO pos(store_id,supplier_id,listing_id,qty,cost,received,status,eta,created) VALUES(?,?,?,?,?,?,?,?,?)",
                          (sid, supplier, lid, ordered, 100, received, status, day, timestamp))
                oid = app.insert_id(c, "INSERT INTO orders(store_id,farmer_id,status,fulfillment,payment_method,contact,total,created,updated,completed_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
                                    (sid, farmer, "Completed", "Pickup", "Cash", "Synthetic", qty*price, timestamp, timestamp, timestamp))
                c.execute("INSERT INTO order_lines(order_id,listing_id,name,sku,unit,qty,price,returned) VALUES(?,?,?,?,?,?,?,?)",
                          (oid, lid, "Scoped report listing", "RPT-A", "bag", qty, price, returned))
                stores.append(sid)
                listings.append(lid)
            # Existing history on a now-inactive listing still contributes sales,
            # but the listing must not appear in the current inventory snapshot.
            hidden = app.insert_id(c, "INSERT INTO listings(store_id,sku,name,category,unit,price,active) VALUES(?,?,?,?,?,?,0)",
                                   (stores[0], "RPT-Z", "Inactive report listing", category, "bag", 125))
            oid = app.insert_id(c, "INSERT INTO orders(store_id,farmer_id,status,fulfillment,payment_method,contact,total,created,updated,completed_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
                                (stores[0], farmer, "Completed", "Pickup", "Cash", "Synthetic", 250, timestamp, timestamp, timestamp))
            c.execute("INSERT INTO order_lines(order_id,listing_id,name,sku,unit,qty,price) VALUES(?,?,?,?,?,?,?)",
                      (oid, hidden, "Inactive report listing", "RPT-Z", "bag", 2, 125))

        params = {"start": day, "end": day, "category": category}
        for index, (sid, sales, units, orders, ordered, received, low, status) in enumerate((
            (stores[0], 450, 4, 2, 4, 2, 1, "Partial"),
            (stores[1], 800, 4, 1, 7, 0, 0, "Approved"),
        )):
            scoped = {**params, "store_id": sid}
            response = self.get("/reports", "admin", params=scoped)
            self.assertEqual(response.status_code, 200, response.text)
            report = response.json()
            self.assertEqual(report["store_id"], sid)
            self.assertEqual((report["sales"], report["low_stock"]), (sales, low))
            self.assertEqual(report["trend"], [{"date": day, "sales": sales, "units": units}])
            self.assertEqual(report["orders"], [{"status": "Completed", "count": orders}])
            self.assertEqual(report["procurement"], [{"status": status, "count": 1, "ordered": ordered, "received": received}])
            self.assertEqual([r["id"] for r in report["inventory"]], [listings[index]])
            csv = self.get("/reports/export", "admin", params=scoped)
            self.assertEqual(csv.status_code, 200, csv.text)
            self.assertEqual(csv.text.strip().splitlines(), ["Date,Net sales PHP,Units", f"{day},{sales/100:.2f},{units}"])

        aggregate = self.get("/reports", "admin", params=params).json()
        self.assertIsNone(aggregate["store_id"])
        self.assertEqual(aggregate["sales"], 1250)
        self.assertEqual(aggregate["trend"], [{"date": day, "sales": 1250, "units": 8}])
        self.assertEqual(aggregate["orders"], [{"status": "Completed", "count": 3}])
        self.assertEqual({x["id"] for x in aggregate["inventory"]}, set(listings))
        self.assertEqual(aggregate["low_stock"], 1)
        self.assertEqual(sum(x["ordered"] for x in aggregate["procurement"]), 11)
        self.assertEqual(sum(x["received"] for x in aggregate["procurement"]), 2)
        self.assertEqual(self.get("/reports/export", "admin", params=params).text.strip().splitlines(),
                         ["Date,Net sales PHP,Units", f"{day},12.50,8"])
        out_of_range = self.get("/reports", "admin", params={**params, "store_id": stores[0],
                                "start": "2041-04-04", "end": "2041-04-04"}).json()
        self.assertEqual((out_of_range["sales"], out_of_range["trend"], out_of_range["orders"], out_of_range["procurement"]),
                         (0, [], [], []))
        self.assertEqual([x["id"] for x in out_of_range["inventory"]], [listings[0]])
        wrong_category = self.get("/reports", "admin", params={**params, "store_id": stores[0],
                                  "category": "No such report category"}).json()
        self.assertEqual((wrong_category["sales"], wrong_category["inventory"], wrong_category["orders"], wrong_category["procurement"]),
                         (0, [], [], []))

        self.assertIsNone(self.get("/reports", "manager").json()["store_id"])
        for path in ("/reports", "/reports/export"):
            for role in ("manager", "manager2", "staff", "farmer"):
                for sid in (1, 2, stores[0]):
                    with self.subTest(path=path, role=role, sid=sid):
                        self.assertEqual(self.get(path, role, params={"store_id": sid}).status_code, 403)
            self.assertEqual(self.get(path, "admin", params={"store_id": 999999}).status_code, 404)
            for invalid in ("", "0", "-1", "+1", "01", " 1", "1 ", "１", "1.5", "1 OR 1=1", "a", str(2**31), str(2**63)):
                with self.subTest(path=path, invalid=invalid):
                    self.assertEqual(self.get(path, "admin", params={"store_id": invalid}).status_code, 422)
            self.assertEqual(self.get(path, "admin", params=[("store_id", stores[0]), ("store_id", stores[1])]).status_code, 422)

    def test_sales_detail_page_scope_reconciliation_and_large_day(self):
        # Synthetic completed lines in the isolated SQLite database, including
        # a >500-line day, returns, inactive listings and cross-store/date rows.
        path, legacy = "/reports/sales-detail-page", "/reports/sales-detail"
        day, category = "2047-09-02", "QA high volume sales"
        early, late = day+"T00:00:00+00:00", day+"T23:59:59.999999+00:00"
        private = "QA sales private customer"
        order_ids, listing_ids, expected = [], [], []
        def cleanup():
            with app.db(True) as c:
                for oid in order_ids:
                    c.execute("DELETE FROM order_lines WHERE order_id=?", (oid,))
                    c.execute("DELETE FROM orders WHERE id=?", (oid,))
                for lid in listing_ids:
                    c.execute("DELETE FROM listings WHERE id=?", (lid,))
        self.addCleanup(cleanup)
        with app.db(True) as c:
            farmer = app.one(c, "SELECT id FROM users WHERE email=?", ("farmer@demo.test",))["id"]
            def listing(sid,sku,group=category,active=1):
                lid=app.insert_id(c,"INSERT INTO listings(store_id,sku,name,category,unit,price,active) VALUES(?,?,?,?,?,?,?)",
                                  (sid,sku,"QA sales current listing",group,"bag",999,active))
                listing_ids.append(lid)
                return lid
            def line(sid,lid,sku,group,qty,returned,price,completed,status="Completed"):
                oid=app.insert_id(c,"INSERT INTO orders(store_id,farmer_id,status,fulfillment,payment_method,contact,address,total,created,updated,completed_at,notes) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
                                  (sid,farmer,status,"Pickup","Cash",private,private,qty*price,early,early,completed,private))
                order_ids.append(oid)
                lid_line=app.insert_id(c,"INSERT INTO order_lines(order_id,listing_id,name,sku,unit,qty,returned,price) VALUES(?,?,?,?,?,?,?,?)",
                                       (oid,lid,"QA snapshot",sku,"bag",qty,returned,price))
                return dict(order_id=oid,store_id=sid,date=completed[:10],line_id=lid_line,listing_id=lid,name="QA snapshot",sku=sku,unit="bag",category=group,qty=qty,returned=returned,price=price)
            own=listing(1,"QA-SALES-A")
            inactive=listing(1,"QA-SALES-HIST",active=0)
            foreign=listing(2,"QA-SALES-FOREIGN")
            mixed=listing(1,"QA-SALES-MIX","QA other sales")
            for i in range(503):
                hist=i%2==0
                expected.append(line(1,inactive if hist else own,"HIST-SNAPSHOT" if hist else "OWN-SNAPSHOT",category,4,i%5,0 if i==0 else 101+i%3,early if hist else late))
            foreign_line=line(2,foreign,"FOREIGN-SNAPSHOT",category,7,2,170,late)
            mixed_line=line(1,mixed,"MIXED-SNAPSHOT","QA other sales",2,1,130,late)
            line(1,own,"OUTSIDE-BEFORE",category,4,0,100,"2047-09-01T23:59:59+00:00")
            line(1,own,"OUTSIDE-AFTER",category,4,0,100,"2047-09-03T00:00:00+00:00")
            line(1,own,"NOT-COMPLETED",category,4,0,100,late,status="Ready")
        expected.sort(key=lambda row:row["line_id"],reverse=True)
        params={"date":day,"category":category}
        total_sales=sum((x["qty"]-x["returned"])*x["price"] for x in expected)
        total_units=sum(x["qty"]-x["returned"] for x in expected)
        self.assertEqual(self.get("/reports","manager",params={"start":day,"end":day,"category":category}).json()["trend"],
                         [{"date":day,"sales":total_sales,"units":total_units}])
        self.assertEqual(self.get(legacy,"manager",params=params).status_code,422)
        header=dict(date=day,category=category,store_id=1,count=len(expected),sales=total_sales,units=total_units)
        default=self.get(path,"manager",params=params)
        self.assertEqual(default.status_code,200,default.text)
        self.assertEqual(default.json(),{**header,"limit":25,"before_id":None,"items":expected[:25],"next_before_id":expected[24]["line_id"]})
        collected=[]
        cursor=None
        while True:
            query={**params,"limit":50}
            if cursor is not None: query["before_id"]=cursor
            response=self.get(path,"manager",params=query)
            self.assertEqual(response.status_code,200,response.text)
            self.assertNotIn(private,response.text)
            page=response.json()
            want=expected[len(collected):len(collected)+50]
            next_cursor=want[-1]["line_id"] if len(collected)+len(want)<len(expected) else None
            self.assertEqual(page,{**header,"limit":50,"before_id":cursor,"items":want,"next_before_id":next_cursor})
            collected.extend(page["items"])
            if next_cursor is None: break
            self.assertTrue(cursor is None or next_cursor<cursor)
            cursor=next_cursor
        self.assertEqual(collected,expected)
        self.assertEqual(self.get(path,"manager",params={**params,"before_id":expected[-1]["line_id"]}).json(),
                         {**header,"limit":25,"before_id":expected[-1]["line_id"],"items":[],"next_before_id":None})
        other=self.get(path,"manager2",params=params).json()
        self.assertEqual(other,{"date":day,"category":category,"store_id":2,"count":1,"sales":850,"units":5,
                                "limit":25,"before_id":None,"items":[foreign_line],"next_before_id":None})
        all_categories=self.get(path,"manager",params={"date":day}).json()
        self.assertEqual((all_categories["category"],all_categories["count"],all_categories["sales"],all_categories["units"]),
                         ("",len(expected)+1,total_sales+130,total_units+1))
        self.assertEqual(all_categories["items"][0],mixed_line)
        empty=self.get(path,"manager",params={**params,"category":"missing category"}).json()
        self.assertEqual(empty,{"date":day,"category":"missing category","store_id":1,"count":0,"sales":0,"units":0,
                                "limit":25,"before_id":None,"items":[],"next_before_id":None})
        for role in ("admin","staff","farmer","farmer2"):
            self.assertEqual(self.get(path,role,params=params).status_code,403)
        self.assertEqual(self.get(path,params=params).status_code,401)
        for extra in ({"store_id":2},{"q":"secret"},{"date":"2047-02-30"},{"date":"2047-W01-1"},
                      {"category":"a"*501},{"category":"a\x00b"},
                      *({"limit":v} for v in ("","0","-1","+1","01","1.5","51")),
                      *({"before_id":v} for v in ("","0","-1","+1","01","1.5",str(2**53)))):
            with self.subTest(extra=extra):
                self.assertEqual(self.get(path,"manager",params={**params,**extra}).status_code,422)
        for key,val in (("date",day),("category",category),("limit","25"),("before_id","1")):
            with self.subTest(key=key):
                query=[(k,v) for k,v in params.items() if k!=key]+[(key,val),(key,val)]
                self.assertEqual(self.get(path,"manager",params=query).status_code,422)

    def test_movement_bi_is_scoped_grouped_and_csv_safe(self):
        # Dedicated synthetic date/category; never mix quantities of unlike
        # recorded units or expose private ledger source/actor/reason fields.
        category = "QA stock movement report"
        day = "2042-05-02"
        early, late = day + "T00:00:00+00:00", day + "T23:59:59+00:00"
        before, after = "2042-05-01T23:59:59+00:00", "2042-05-03T00:00:00+00:00"
        marker = "private movement fixture marker"
        formula_category, formula_unit = "=QA formula", "@QA unit"
        with app.db(True) as c:
            inactive_store = app.insert_id(c, "INSERT INTO stores(name,location,active) VALUES(?,?,0)",
                                           ("QA historical movements", "Synthetic"))

            def listing(sid, sku, unit, active, events, group=category):
                lid = app.insert_id(c, "INSERT INTO listings(store_id,sku,name,category,unit,price,on_hand,active) VALUES(?,?,?,?,?,?,?,?)",
                                    (sid, sku, "QA movement listing", group, unit, 100,
                                     sum(delta for _, delta, _ in events), active))
                for kind, delta, timestamp in events:
                    c.execute("INSERT INTO movements(listing_id,delta,kind,source,actor,reason,created) VALUES(?,?,?,?,?,?,?)",
                              (lid, delta, kind, marker, marker, marker, timestamp))

            listing(1, "QA-MOVE-BAG-1", "bag", 1, [
                ("Adjustment", 5, early), ("Adjustment", -3, late),
                ("Receipt", 4, early), ("Issue", -2, late), ("Return", 1, early),
                ("Opening", 100, before), ("Opening", 101, after)])
            listing(2, "QA-MOVE-BAG-2", "bag", 0, [
                ("Opening", 20, before), ("Adjustment", 7, early), ("Adjustment", -4, late), ("Issue", -5, late)])
            listing(2, "QA-MOVE-PACK-2", "pack", 1, [
                ("Receipt", 11, early), ("Issue", -2, late)])
            listing(inactive_store, "QA-MOVE-HIST", "bag", 1, [("Opening", 9, early)])
            listing(1, "QA-MOVE-FORMULA", formula_unit, 1, [("Receipt", 3, early)], formula_category)

        def group(unit, kind, count, inbound, outbound, cat=category):
            return dict(category=cat, unit=unit, kind=kind, count=count,
                        inbound=inbound, outbound=outbound, net=inbound-outbound)

        store1 = [
            group("bag", "Adjustment", 2, 5, 3),
            group("bag", "Issue", 1, 0, 2),
            group("bag", "Receipt", 1, 4, 0),
            group("bag", "Return", 1, 1, 0),
        ]
        store2 = [
            group("bag", "Adjustment", 2, 7, 4),
            group("bag", "Issue", 1, 0, 5),
            group("pack", "Issue", 1, 0, 2),
            group("pack", "Receipt", 1, 11, 0),
        ]
        historical = [group("bag", "Opening", 1, 9, 0)]
        aggregate = [
            group("bag", "Adjustment", 4, 12, 7),
            group("bag", "Issue", 2, 0, 7),
            group("bag", "Opening", 1, 9, 0),
            group("bag", "Receipt", 1, 4, 0),
            group("bag", "Return", 1, 1, 0),
            group("pack", "Issue", 1, 0, 2),
            group("pack", "Receipt", 1, 11, 0),
        ]
        params = {"start": day, "end": day, "category": category}
        csv_path = "/reports/export/movements"
        header = ["Category", "Unit", "Movement type", "Entries", "Inbound units", "Outbound units", "Net change"]

        def expect_report(role, query, expected, neutralize=False):
            response = self.get("/reports", role, params=query)
            self.assertEqual(response.status_code, 200, response.text)
            self.assertEqual(response.json()["movements"], expected)
            self.assertNotIn(marker, response.text)
            exported = self.get(csv_path, role, params=query)
            self.assertEqual(exported.status_code, 200, exported.text)
            self.assertIn("text/csv", exported.headers["content-type"])
            self.assertIn("agrigrow-movements.csv", exported.headers["content-disposition"])
            expected_csv = [header]
            for row in expected:
                labels = [row[k] for k in ("category", "unit", "kind")]
                if neutralize:
                    labels[:2] = ["'" + value for value in labels[:2]]
                expected_csv.append(labels + [str(row[k]) for k in ("count", "inbound", "outbound", "net")])
            self.assertEqual(list(csv.reader(io.StringIO(exported.text))), expected_csv)
            self.assertNotIn(marker, exported.text)

        expect_report("manager", params, store1)
        expect_report("manager2", params, store2)
        expect_report("admin", params, aggregate)
        for sid, expected in ((1, store1), (2, store2), (inactive_store, historical)):
            expect_report("admin", {**params, "store_id": sid}, expected)
        expect_report("admin", {**params, "start": "2042-05-03", "end": "2042-05-03"},
                      [group("bag", "Opening", 1, 101, 0)])
        expect_report("admin", {**params, "start": "2042-05-04", "end": "2042-05-04"}, [])
        expect_report("admin", {**params, "category": "No such movement category"}, [])
        expect_report("manager", {**params, "category": formula_category},
                      [group(formula_unit, "Receipt", 1, 3, 0, cat=formula_category)], neutralize=True)
        for endpoint in ("/reports", csv_path):
            for role in ("farmer", "farmer2", "staff"):
                self.assertEqual(self.get(endpoint, role, params=params).status_code, 403)
            self.assertEqual(self.get(endpoint, None, params=params).status_code, 401)
            for role in ("manager", "manager2"):
                for sid in (1, 2, inactive_store):
                    self.assertEqual(self.get(endpoint, role, params={**params, "store_id": sid}).status_code, 403)
            self.assertEqual(self.get(endpoint, "admin", params={**params, "store_id": 999999}).status_code, 404)
            for invalid in ("", "0", "-1", "+1", "01", "1.5", "1 OR 1=1", str(2**31)):
                self.assertEqual(self.get(endpoint, "admin", params={**params, "store_id": invalid}).status_code, 422)
            self.assertEqual(self.get(endpoint, "admin", params=[*params.items(), ("store_id", 1), ("store_id", 2)]).status_code, 422)
            for invalid_range in ({"start": "2042-05-03", "end": day}, {"start": "2042-W18-5"}):
                self.assertEqual(self.get(endpoint, "admin", params={**params, **invalid_range}).status_code, 422)

        # Read-only group references reconcile to the same aggregate,
        # independent of page size, and omit private operational fields.
        detail = "/reports/movement-detail"
        query = {**params, "group_category": category, "unit": "bag", "kind": "Adjustment"}
        response = self.get(detail, "manager", params={**query, "limit": 1})
        self.assertEqual(response.status_code, 200, response.text)
        page = response.json()
        self.assertEqual(set(page), {
            "start", "end", "category", "group_category", "unit", "kind", "store_id",
            "count", "inbound", "outbound", "net", "limit", "before_id", "items", "next_before_id"
        })
        self.assertEqual({k: page[k] for k in query}, query)
        self.assertEqual((page["store_id"], page["count"], page["inbound"], page["outbound"],
                          page["net"], page["limit"], page["before_id"]), (1, 2, 5, 3, 2, 1, None))
        self.assertEqual(len(page["items"]), 1)
        row = page["items"][0]
        self.assertEqual(set(row), {"id", "store_id", "listing_id", "sku", "category", "unit", "kind", "date", "delta"})
        self.assertEqual((row["store_id"], row["sku"], row["category"], row["unit"], row["kind"], row["date"], row["delta"]),
                         (1, "QA-MOVE-BAG-1", category, "bag", "Adjustment", day, -3))
        self.assertEqual(page["next_before_id"], row["id"])
        self.assertNotIn(marker, response.text)
        self.assertNotIn("QA-MOVE-BAG-2", response.text)
        older = self.get(detail, "manager", params={**query, "limit": 1, "before_id": row["id"]}).json()
        self.assertEqual((older["count"], older["inbound"], older["outbound"], older["net"],
                          older["before_id"], older["next_before_id"]), (2, 5, 3, 2, row["id"], None))
        self.assertEqual(len(older["items"]), 1)
        self.assertLess(older["items"][0]["id"], row["id"])
        self.assertEqual((older["items"][0]["sku"], older["items"][0]["delta"]), ("QA-MOVE-BAG-1", 5))

        other = self.get(detail, "manager2", params={**query, "category": ""})
        self.assertEqual(other.status_code, 200, other.text)
        result = other.json()
        self.assertEqual((result["store_id"], result["count"], result["inbound"], result["outbound"], result["net"], result["limit"]),
                         (2, 2, 7, 4, 3, 25))
        self.assertEqual([(r["sku"], r["delta"]) for r in result["items"]],
                         [("QA-MOVE-BAG-2", -4), ("QA-MOVE-BAG-2", 7)])
        self.assertNotIn("QA-MOVE-BAG-1", other.text)
        self.assertNotIn(marker, other.text)
        empty = self.get(detail, "manager", params={**query, "unit": "pack"}).json()
        self.assertEqual((empty["count"], empty["inbound"], empty["outbound"], empty["net"], empty["items"], empty["next_before_id"]),
                         (0, 0, 0, 0, [], None))
        self.assertEqual(self.get(detail, None, params=query).status_code, 401)
        for role in ("admin", "staff", "farmer", "farmer2"):
            self.assertEqual(self.get(detail, role, params=query).status_code, 403)
        for patch in ({"store_id": 2}, {"kind": "Unknown"}, {"unit": ""}, {"group_category": ""},
                      {"group_category": "Different"}, {"category": "x" * 501},
                      {"limit": 0}, {"limit": 51}, {"limit": "1.5"}, {"before_id": 0},
                      {"before_id": "1 OR 1=1"}, {"start": "2042-02-30"}, {"end": "2042-05-01"}):
            with self.subTest(patch=patch):
                self.assertEqual(self.get(detail, "manager", params={**query, **patch}).status_code, 422)
        self.assertEqual(self.get(detail, "manager", params=[*query.items(), ("unit", "pack")]).status_code, 422)

    def test_order_status_csv_matches_authorized_creation_date_aggregate(self):
        # Fixed synthetic date/category, isolated in this suite's temporary DB.
        # Duplicate category lines, inactive history and completion timestamps
        # deliberately differ from the report's order-level creation-date basis.
        category, other_category = "QA order status report", "QA mixed order category"
        day = "2043-06-02"
        early, late = day + "T00:00:00+00:00", day + "T23:59:59.999999+00:00"
        before, after = "2043-06-01T23:59:59+00:00", "2043-06-03T00:00:00+00:00"
        marker = "private order status fixture marker"
        fixture_orders, fixture_listings, fixture_stores = [], [], []
        def cleanup():
            # The SQLite suite shares its temporary DB across cases. Only
            # remove the exact records this case created so all-date report
            # assertions in other cases remain independent.
            with app.db(True) as c:
                for oid in fixture_orders:
                    c.execute("DELETE FROM order_lines WHERE order_id=?", (oid,))
                    c.execute("DELETE FROM orders WHERE id=?", (oid,))
                for lid in fixture_listings:
                    c.execute("DELETE FROM listings WHERE id=?", (lid,))
                for sid in fixture_stores:
                    c.execute("DELETE FROM stores WHERE id=?", (sid,))
        self.addCleanup(cleanup)
        with app.db(True) as c:
            farmer = app.one(c, "SELECT id FROM users WHERE email=?", ("farmer@demo.test",))["id"]
            historical = app.insert_id(c, "INSERT INTO stores(name,location,active) VALUES(?,?,0)",
                                       ("QA historical order statuses", "Synthetic"))
            fixture_stores.append(historical)
            def listing(sid, sku, group=category, active=1):
                lid = app.insert_id(c, "INSERT INTO listings(store_id,sku,name,category,unit,price,active) VALUES(?,?,?,?,?,?,?)",
                                    (sid, sku, marker, group, "bag", 100, active))
                fixture_listings.append(lid)
                return lid
            def order(sid, status, created, lines, completed_at=None):
                oid = app.insert_id(c, "INSERT INTO orders(store_id,farmer_id,status,fulfillment,payment_method,contact,total,created,updated,completed_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
                                    (sid, farmer, status, "Pickup", "Cash", marker, 100*len(lines), created, created, completed_at))
                fixture_orders.append(oid)
                for lid in lines:
                    c.execute("INSERT INTO order_lines(order_id,listing_id,name,sku,unit,qty,price) VALUES(?,?,?,?,?,?,?)",
                              (oid, lid, marker, "QA order fixture", "bag", 1, 100))
            first = listing(1, "QA-OSC-A")
            second = listing(1, "QA-OSC-B", active=0)
            mixed = listing(1, "QA-OSC-MIX", other_category)
            foreign = listing(2, "QA-OSC-FOREIGN")
            foreign_mixed = listing(2, "QA-OSC-FOREIGN-MIX", other_category)
            retired = listing(historical, "QA-OSC-HIST", active=0)
            order(1, "Submitted", early, [first, second, mixed])
            order(1, "Completed", late, [second], after)
            order(1, "Cancelled", early, [mixed])
            order(1, "Confirmed", before, [first])
            order(1, "Ready", after, [first])
            order(2, "Confirmed", early, [foreign])
            order(2, "Completed", late, [foreign, foreign_mixed], after)
            order(historical, "Cancelled", late, [retired])

        params = {"start": day, "end": day, "category": category}
        csv_path = "/reports/export/orders"
        def expect_report(role, query, expected):
            report = self.get("/reports", role, params=query)
            self.assertEqual(report.status_code, 200, report.text)
            self.assertEqual(report.json()["orders"], [{"status": status, "count": count} for status, count in expected])
            exported = self.get(csv_path, role, params=query)
            self.assertEqual(exported.status_code, 200, exported.text)
            self.assertIn("text/csv", exported.headers["content-type"])
            self.assertIn("agrigrow-orders.csv", exported.headers["content-disposition"])
            self.assertEqual(list(csv.reader(io.StringIO(exported.text))),
                             [["Current status", "Orders"]] + [[status, str(count)] for status, count in expected])
            self.assertNotIn(marker, exported.text)

        own = [("Completed", 1), ("Submitted", 1)]
        other = [("Completed", 1), ("Confirmed", 1)]
        retired = [("Cancelled", 1)]
        aggregate = [("Cancelled", 1), ("Completed", 2), ("Confirmed", 1), ("Submitted", 1)]
        expect_report("manager", params, own)
        expect_report("manager2", params, other)
        expect_report("admin", params, aggregate)
        for sid, expected in ((1, own), (2, other), (historical, retired)):
            expect_report("admin", {**params, "store_id": sid}, expected)
        expect_report("admin", {**params, "category": other_category},
                      [("Cancelled", 1), ("Completed", 1), ("Submitted", 1)])
        expect_report("admin", {**params, "category": ""},
                      [("Cancelled", 2), ("Completed", 2), ("Confirmed", 1), ("Submitted", 1)])
        expect_report("admin", {**params, "start": "2043-06-01", "end": "2043-06-01"}, [("Confirmed", 1)])
        expect_report("admin", {**params, "start": "2043-06-03", "end": "2043-06-03"}, [("Ready", 1)])
        expect_report("admin", {**params, "start": "2043-06-04", "end": "2043-06-04"}, [])
        expect_report("admin", {**params, "category": "No such order category"}, [])
        for endpoint in ("/reports", csv_path):
            self.assertEqual(self.get(endpoint, None, params=params).status_code, 401)
            for role in ("farmer", "farmer2", "staff"):
                self.assertEqual(self.get(endpoint, role, params=params).status_code, 403)
            for role in ("manager", "manager2"):
                for sid in (1, 2, historical):
                    self.assertEqual(self.get(endpoint, role, params={**params, "store_id": sid}).status_code, 403)
            self.assertEqual(self.get(endpoint, "admin", params={**params, "store_id": 999999}).status_code, 404)
            for invalid in ("", "0", "-1", "+1", "01", "1.5", "1 OR 1=1", str(2**31)):
                self.assertEqual(self.get(endpoint, "admin", params={**params, "store_id": invalid}).status_code, 422)
            self.assertEqual(self.get(endpoint, "admin", params=[*params.items(), ("store_id", 1), ("store_id", 2)]).status_code, 422)
            for invalid_range in ({"start": "2043-06-03"}, {"end": "2043-02-30"}, {"start": "2043-W22-5"}):
                self.assertEqual(self.get(endpoint, "admin", params={**params, **invalid_range}).status_code, 422)

        # Count and receipt of references share the report scope, including
        # inactive history and an order containing multiple matching lines.
        detail_path="/reports/order-detail"
        for role,index,sid in (("manager",1,1),("manager2",6,2)):
            query={**params,"status":"Completed","limit":1}
            resp=self.get(detail_path,role,params=query)
            self.assertEqual(resp.status_code,200,resp.text)
            page=resp.json()
            self.assertEqual(page,{"start":day,"end":day,"category":category,"status":"Completed","store_id":sid,
                                   "count":1,"limit":1,"before_id":None,"next_before_id":None,
                                   "items":[{"id":fixture_orders[index],"store_id":sid,"status":"Completed","date":day}]})
            self.assertNotIn(marker,resp.text)
        query={**params,"status":"Submitted","limit":1}
        page=self.get(detail_path,"manager",params=query).json()
        self.assertEqual(page["count"],1)
        self.assertEqual(page["items"][0]["id"],fixture_orders[0])
        with app.db(True) as c:
            order(1,"Submitted",late,[second])
        page=self.get(detail_path,"manager",params=query).json()
        self.assertEqual((page["count"],page["items"][0]["id"],page["next_before_id"]),(2,fixture_orders[-1],fixture_orders[-1]))
        older=self.get(detail_path,"manager",params={**query,"before_id":page["next_before_id"]}).json()
        self.assertEqual((older["count"],older["items"][0]["id"],older["next_before_id"]),(2,fixture_orders[0],None))
        self.assertEqual(self.get(detail_path,"manager2",params=query).json()["items"],[])
        self.assertEqual(self.get(detail_path,None,params=query).status_code,401)
        for role in ("admin","staff","farmer"):
            self.assertEqual(self.get(detail_path,role,params=query).status_code,403)
        for bad in ({"store_id":2},{"limit":0},{"limit":51},{"status":"Invalid"},{"before_id":0},
                    {"start":"2043-06-03"},{"end":"2043-02-30"},{"category":"x"*501}):
            self.assertEqual(self.get(detail_path,"manager",params={**query,**bad}).status_code,422,bad)
        self.assertEqual(self.get(detail_path,"manager",params=[*query.items(),("status","Completed")]).status_code,422)

    def test_procurement_csv_matches_authorized_creation_date_aggregate(self):
        # Synthetic quantities on creation-day boundaries in the temporary DB.
        # Inactive history is included, but unlike categories/stores are scoped.
        category, other_category = "QA procurement report", "QA other procurement category"
        day = "2044-07-03"
        early, late = day + "T00:00:00+00:00", day + "T23:59:59.999999+00:00"
        before, after = "2044-07-02T23:59:59+00:00", "2044-07-04T00:00:00+00:00"
        marker = "private procurement fixture marker"
        fixture_pos, fixture_suppliers, fixture_listings, fixture_stores = [], [], [], []
        def cleanup():
            with app.db(True) as c:
                for pid in fixture_pos:
                    c.execute("DELETE FROM pos WHERE id=?", (pid,))
                for supplier in fixture_suppliers:
                    c.execute("DELETE FROM suppliers WHERE id=?", (supplier,))
                for lid in fixture_listings:
                    c.execute("DELETE FROM listings WHERE id=?", (lid,))
                for sid in fixture_stores:
                    c.execute("DELETE FROM stores WHERE id=?", (sid,))
        self.addCleanup(cleanup)
        with app.db(True) as c:
            historical = app.insert_id(c, "INSERT INTO stores(name,location,active) VALUES(?,?,0)",
                                       ("QA historical procurement", "Synthetic"))
            fixture_stores.append(historical)
            def listing(sid, sku, group=category, active=1):
                lid = app.insert_id(c, "INSERT INTO listings(store_id,sku,name,category,unit,price,active) VALUES(?,?,?,?,?,?,?)",
                                    (sid, sku, marker, group, "bag", 100, active))
                fixture_listings.append(lid)
                return lid
            def supplier(sid, active=1):
                sup = app.insert_id(c, "INSERT INTO suppliers(store_id,name,contact,lead_days,active) VALUES(?,?,?,?,?)",
                                    (sid, marker, marker, 2, active))
                fixture_suppliers.append(sup)
                return sup
            def po(sid, sup, lid, status, qty, accepted, created):
                pid = app.insert_id(c, "INSERT INTO pos(store_id,supplier_id,listing_id,status,qty,received,cost,eta,created) VALUES(?,?,?,?,?,?,?,?,?)",
                                    (sid, sup, lid, status, qty, accepted, 987654321, day, created))
                fixture_pos.append(pid)
            first = listing(1, "QA-PC-A")
            second = listing(1, "QA-PC-B", active=0)
            mixed = listing(1, "QA-PC-MIX", other_category)
            foreign = listing(2, "QA-PC-FOREIGN")
            retired = listing(historical, "QA-PC-HIST", active=0)
            own_sup, foreign_sup, retired_sup = supplier(1), supplier(2), supplier(historical, active=0)
            po(1, own_sup, first, "Approved", 11, 0, early)
            po(1, own_sup, second, "Approved", 5, 0, late)
            po(1, own_sup, first, "Draft", 3, 0, early)
            po(1, own_sup, second, "Partial", 8, 3, late)
            po(1, own_sup, second, "Received", 4, 4, late)
            po(1, own_sup, mixed, "Draft", 90, 0, early)
            po(1, own_sup, first, "Draft", 40, 0, before)
            po(1, own_sup, first, "Received", 50, 50, after)
            po(2, foreign_sup, foreign, "Partial", 9, 2, early)
            po(historical, retired_sup, retired, "Received", 6, 6, late)

        params = {"start": day, "end": day, "category": category}
        csv_path = "/reports/export/procurement"
        def expect_report(role, query, expected):
            report = self.get("/reports", role, params=query)
            self.assertEqual(report.status_code, 200, report.text)
            self.assertEqual(report.json()["procurement"],
                             [{"status": status, "count": count, "ordered": ordered, "received": accepted}
                              for status, count, ordered, accepted in expected])
            exported = self.get(csv_path, role, params=query)
            self.assertEqual(exported.status_code, 200, exported.text)
            self.assertIn("text/csv", exported.headers["content-type"])
            self.assertIn("agrigrow-procurement.csv", exported.headers["content-disposition"])
            self.assertEqual(list(csv.reader(io.StringIO(exported.text))),
                             [["Current status", "Purchase orders", "Ordered listing units", "Accepted listing units", "Outstanding listing units"]] +
                             [[status, str(count), str(ordered), str(accepted), str(ordered-accepted)] for status, count, ordered, accepted in expected])
            for private in (marker, "987654321", "QA-PC-A", "QA-PC-FOREIGN"):
                self.assertNotIn(private, exported.text)

        own = [("Approved", 2, 16, 0), ("Draft", 1, 3, 0), ("Partial", 1, 8, 3), ("Received", 1, 4, 4)]
        other = [("Partial", 1, 9, 2)]
        retired = [("Received", 1, 6, 6)]
        aggregate = [("Approved", 2, 16, 0), ("Draft", 1, 3, 0), ("Partial", 2, 17, 5), ("Received", 2, 10, 10)]
        expect_report("manager", params, own)
        expect_report("manager2", params, other)
        expect_report("admin", params, aggregate)
        for sid, expected in ((1, own), (2, other), (historical, retired)):
            expect_report("admin", {**params, "store_id": sid}, expected)
        expect_report("admin", {**params, "category": other_category}, [("Draft", 1, 90, 0)])
        expect_report("admin", {**params, "category": ""},
                      [("Approved", 2, 16, 0), ("Draft", 2, 93, 0), ("Partial", 2, 17, 5), ("Received", 2, 10, 10)])
        expect_report("admin", {**params, "start": "2044-07-02", "end": "2044-07-02"}, [("Draft", 1, 40, 0)])
        expect_report("admin", {**params, "start": "2044-07-04", "end": "2044-07-04"}, [("Received", 1, 50, 50)])
        expect_report("admin", {**params, "start": "2044-07-05", "end": "2044-07-05"}, [])
        expect_report("admin", {**params, "category": "No such procurement category"}, [])
        for endpoint in ("/reports", csv_path):
            self.assertEqual(self.get(endpoint, None, params=params).status_code, 401)
            for role in ("farmer", "farmer2", "staff"):
                self.assertEqual(self.get(endpoint, role, params=params).status_code, 403)
            for role in ("manager", "manager2"):
                for sid in (1, 2, historical):
                    self.assertEqual(self.get(endpoint, role, params={**params, "store_id": sid}).status_code, 403)
            self.assertEqual(self.get(endpoint, "admin", params={**params, "store_id": 999999}).status_code, 404)
            for invalid in ("", "0", "-1", "+1", "01", "1.5", "1 OR 1=1", str(2**31)):
                self.assertEqual(self.get(endpoint, "admin", params={**params, "store_id": invalid}).status_code, 422)
            self.assertEqual(self.get(endpoint, "admin", params=[*params.items(), ("store_id", 1), ("store_id", 2)]).status_code, 422)
            for invalid_range in ({"start": "2044-07-04"}, {"end": "2044-02-30"}, {"start": "2044-W26-5"}):
                self.assertEqual(self.get(endpoint, "admin", params={**params, **invalid_range}).status_code, 422)

        # The manager reference register shares the exact aggregate population
        # and quantities, including inactive listing/supplier history.
        detail="/reports/procurement-detail"
        query={**params,"status":"Approved","limit":1}
        response=self.get(detail,"manager",params=query)
        self.assertEqual(response.status_code,200,response.text)
        page=response.json()
        self.assertEqual(page,{"start":day,"end":day,"category":category,"status":"Approved","store_id":1,
            "count":2,"ordered":16,"received":0,"limit":1,"before_id":None,"next_before_id":fixture_pos[1],
            "items":[{"id":fixture_pos[1],"store_id":1,"status":"Approved","date":day,
                      "listing_id":second,"sku":"QA-PC-B","category":category,"unit":"bag","ordered":5,"received":0}]})
        self.assertNotIn(marker,response.text)
        self.assertNotIn("987654321",response.text)
        older=self.get(detail,"manager",params={**query,"before_id":page["next_before_id"]}).json()
        self.assertEqual((older["count"],older["ordered"],older["received"],older["next_before_id"]),(2,16,0,None))
        self.assertEqual(older["items"][0]["id"],fixture_pos[0])
        self.assertEqual(self.get(detail,"manager2",params=query).json()["items"],[])
        other=self.get(detail,"manager2",params={**query,"status":"Partial"}).json()
        self.assertEqual((other["store_id"],other["count"],other["ordered"],other["received"],other["items"][0]["id"]),(2,1,9,2,fixture_pos[8]))
        self.assertEqual(self.get(detail,None,params=query).status_code,401)
        for role in ("admin","staff","farmer"):
            self.assertEqual(self.get(detail,role,params=query).status_code,403)
        for bad in ({"store_id":2},{"limit":0},{"limit":51},{"status":"Invalid"},{"before_id":0},
                    {"start":"2044-07-04"},{"end":"2044-02-30"},{"category":"x"*501}):
            self.assertEqual(self.get(detail,"manager",params={**query,**bad}).status_code,422,bad)
        self.assertEqual(self.get(detail,"manager",params=[*query.items(),("status","Received")]).status_code,422)

    def test_inventory_snapshot_csv_is_scoped_current_and_text_safe(self):
        # The report and CSV share their active-listing population. Snapshot
        # quantities must not depend on UTC date filters, and admins must not
        # receive individual listing names, quantities, SKUs or prices.
        category, formula_category = "QA inventory snapshot", '+QA inventory, "formula"'
        formula_name, formula_unit = '=QA inventory, "formula"', "@QA unit"
        manager_header = ["Product","Category","Unit","On hand","Reserved","Available","Threshold","Stock status"]
        admin_header = ["Category","Active listings","At/below threshold","Out of stock"]
        path = "/reports/export/inventory"
        fixture_listings, fixture_stores = [], []
        def cleanup():
            with app.db(True) as c:
                for lid in fixture_listings:
                    c.execute("DELETE FROM listings WHERE id=?", (lid,))
                for sid in fixture_stores:
                    c.execute("DELETE FROM stores WHERE id=?", (sid,))
        self.addCleanup(cleanup)
        with app.db(True) as c:
            retired = app.insert_id(c,"INSERT INTO stores(name,location,active) VALUES(?,?,0)",("QA retired inventory","Synthetic"))
            fixture_stores.append(retired)
            def listing(sid,sku,name,on_hand,reserved,threshold,unit="bag",group=category,active=1):
                lid=app.insert_id(c,"INSERT INTO listings(store_id,sku,name,category,unit,price,on_hand,reserved,threshold,active) VALUES(?,?,?,?,?,?,?,?,?,?)",
                                  (sid,sku,name,group,unit,987654321,on_hand,reserved,threshold,active))
                fixture_listings.append(lid)
                return lid
            out = listing(1,"QA-INV-OUT","A reserved completely",7,7,0)
            low = listing(1,"QA-INV-LOW",'B low, "quoted"',12,4,8,"piece")
            healthy = listing(1,"QA-INV-GOOD","C healthy",9,2,4,"pack")
            listing(1,"QA-INV-HIDDEN","Inactive private name",100,0,5,active=0)
            foreign = listing(2,"QA-INV-OTHER","Other private name",5,0,2,"piece")
            old = listing(retired,"QA-INV-RETIRED","Retired private name",6,6,1)
            formula = listing(1,"QA-INV-FORMULA",formula_name,4,1,1,formula_unit,formula_category)
            listing(1,"QA-INV-BLANK","QA uncategorized",1,0,1,group="")
        filters = {"start":"2046-04-11","end":"2046-04-11","category":category}
        def expect_csv(role,query,header,expected,ids=None):
            report=self.get("/reports",role,params=query)
            self.assertEqual(report.status_code,200,report.text)
            if ids is not None:
                self.assertEqual({x["id"] for x in report.json()["inventory"]},set(ids))
            response=self.get(path,role,params=query)
            self.assertEqual(response.status_code,200,response.text)
            self.assertIn("text/csv",response.headers["content-type"])
            self.assertIn("agrigrow-inventory.csv",response.headers["content-disposition"])
            self.assertEqual(response.headers.get("cache-control"),"no-store")
            self.assertEqual(list(csv.reader(io.StringIO(response.text))),[header]+expected)
            for private in ("987654321","QA-INV-","Inactive private name"):
                self.assertNotIn(private,response.text)
            return report.json(),response.text
        own_rows=[["A reserved completely",category,"bag","7","7","0","0","Out of stock"],
                  ['B low, "quoted"',category,"piece","12","4","8","8","Low stock"],
                  ["C healthy",category,"pack","9","2","7","4","In stock"]]
        own_report, own_csv = expect_csv("manager",filters,manager_header,own_rows,[out,low,healthy])
        self.assertEqual(own_report["low_stock"],2)
        by_id={x["id"]:x for x in own_report["inventory"]}
        for row,lid in zip(own_rows,[out,low,healthy]):
            self.assertEqual([str(by_id[lid][k]) for k in ("on_hand","reserved","available","threshold")],row[3:7])
        late_report,late_csv=expect_csv("manager",{**filters,"start":"2090-01-01","end":"2090-01-02"},manager_header,own_rows,[out,low,healthy])
        self.assertEqual(late_csv,own_csv)
        self.assertEqual(own_report["inventory"],late_report["inventory"])
        expect_csv("manager2",filters,manager_header,[["Other private name",category,"piece","5","0","5","2","In stock"]],[foreign])
        for sid,ids,expected in ((1,[out,low,healthy],[category,"3","2","1"]),
                                 (2,[foreign],[category,"1","0","0"]),
                                 (retired,[old],[category,"1","1","1"]),
                                 (None,[out,low,healthy,foreign,old],[category,"5","3","2"])):
            query = {**filters,"store_id":sid} if sid is not None else filters
            result,content=expect_csv("admin",query,admin_header,[expected],ids)
            self.assertEqual(result["low_stock"],int(expected[2]))
            for private in ("A reserved completely","B low","C healthy","Other private name","Retired private name","bag","piece","pack"):
                self.assertNotIn(private,content)
        expect_csv("manager",{**filters,"category":formula_category},manager_header,
                   [["'"+formula_name,"'"+formula_category,"'"+formula_unit,"4","1","3","1","In stock"]],[formula])
        expect_csv("admin",{**filters,"category":formula_category},admin_header,
                   [["'"+formula_category,"1","0","0"]],[formula])
        for role,header in (("manager",manager_header),("admin",admin_header)):
            expect_csv(role,{**filters,"category":"No such inventory snapshot category"},header,[],[])
        # Verify fallback and ordering of multiple administrator categories.
        # Other fixture categories may exist, so reconcile against report rows.
        query={**filters,"category":"","store_id":1}
        report=self.get("/reports","admin",params=query).json()
        expected={}
        for x in report["inventory"]:
            counts=expected.setdefault(x["category"] or "Uncategorized",[0,0,0])
            counts[0]+=1
            counts[1]+=int(x["available"]<=x["threshold"])
            counts[2]+=int(x["available"]<=0)
        self.assertIn("Uncategorized",expected)
        sanitized=[[("'"+name if name==formula_category else name),*map(str,counts)]
                   for name,counts in sorted(expected.items(),key=lambda item:(-item[1][1],item[0].casefold(),item[0]))]
        expect_csv("admin",query,admin_header,sanitized)
        self.assertEqual(self.get(path,None,params=filters).status_code,401)
        for role in ("farmer","farmer2","staff"):
            self.assertEqual(self.get(path,role,params=filters).status_code,403)
        for role in ("manager","manager2"):
            for sid in (1,2,retired):
                self.assertEqual(self.get(path,role,params={**filters,"store_id":sid}).status_code,403)
        self.assertEqual(self.get(path,"admin",params={**filters,"store_id":999999}).status_code,404)
        for invalid in ("","0","-1","+1","01","1.5","1 OR 1=1",str(2**31)):
            self.assertEqual(self.get(path,"admin",params={**filters,"store_id":invalid}).status_code,422)
        self.assertEqual(self.get(path,"admin",params=[*filters.items(),("store_id",1),("store_id",2)]).status_code,422)
        for invalid_range in ({"start":"2046-04-12"},{"end":"2046-02-30"},{"start":"2046-W15-3"}):
            self.assertEqual(self.get(path,"admin",params={**filters,**invalid_range}).status_code,422)

    def test_audit_history_pages_filters_and_detail_are_scoped(self):
        # Synthetic audit records in the temporary DB only. More than 300
        # records exercise history that the backward-compatible list omits.
        path = "/audit/history"
        day = "2050-06-15"
        early, late = day + "T00:00:00+00:00", day + "T23:59:59.999999+00:00"
        prior, following = "2050-06-14T23:59:59.999999+00:00", "2050-06-16T00:00:00+00:00"
        entity, action = "QA Audit History inventory", "QA Audit History adjustment"
        actor, reason = "QA History Actor", "QA history %_\\ literal"
        bulk = []
        with app.db(True) as c:
            inactive = app.insert_id(c, "INSERT INTO stores(name,location,active) VALUES(?,?,?)",
                                     ("QA inactive audit store", "Synthetic", 0))
            def event(sid, who, what, ref, act, why, when):
                return app.insert_id(c, "INSERT INTO audit(store_id,actor,entity,ref,action,reason,created) VALUES(?,?,?,?,?,?,?)",
                                     (sid, who, what, ref, act, why, when))
            for i in range(325):
                bulk.append(event(1, actor, entity, 750000+i, action, reason, early if i == 0 else late))
            older = event(1, actor, entity, 780001, action, reason, prior)
            newer = event(1, actor, entity, 780002, action, reason, following)
            # Wildcards must remain literal; the similar reason is not a match.
            similar = event(1, actor, entity, 780003, action, "QA history ABC literal", early)
            different = event(1, actor, "QA distinct entity", 780004, "QA distinct action", "Other reason", early)
            foreign = event(2, "QA Foreign Actor", "QA foreign entity", 780005, "QA foreign action", reason, late)
            retired = event(inactive, "QA Retired Actor", "QA retired entity", 780006, "QA retired action", reason, early)
            platform = event(None, "QA Platform Actor", "QA platform entity", 780007, "QA platform action", reason, late)

        def result(role, params=None):
            response = self.get(path, role, params=params or {})
            self.assertEqual(response.status_code, 200, response.text)
            body = response.json()
            self.assertEqual(set(body), {"items", "next_before_id", "filters", "options"})
            self.assertEqual(set(body["filters"]), {"q", "entity", "action", "store_id", "start", "end"})
            self.assertEqual(set(body["options"]), {"entities", "actions", "stores"})
            self.assertTrue(all(type(sid) is int and sid > 0 for sid in body["options"]["stores"]))
            return body

        # A fixed set of matching rows, notwithstanding records inserted between
        # pages. The cursor is exclusive, so there must be no overlap.
        filters = {"q": "%_\\", "entity": entity, "action": action, "start": day, "end": day}
        first = result("manager", filters)
        self.assertEqual(first["filters"], {**filters, "store_id": ""})
        self.assertEqual([row["id"] for row in first["items"]], list(reversed(bulk))[:50])
        self.assertEqual(first["next_before_id"], first["items"][-1]["id"])
        self.assertIn(entity, first["options"]["entities"])
        self.assertIn("QA distinct entity", first["options"]["entities"])
        self.assertIn("QA distinct action", first["options"]["actions"])
        self.assertNotIn("QA foreign entity", first["options"]["entities"])
        self.assertNotIn("QA foreign action", first["options"]["actions"])
        self.assertNotIn("QA retired entity", first["options"]["entities"])
        self.assertNotIn("QA platform entity", first["options"]["entities"])
        self.assertEqual(first["options"]["stores"], [])
        with app.db(True) as c:
            intervening = event(1, actor, entity, 780008, action, reason, late)
        got = [row["id"] for row in first["items"]]
        cursor = first["next_before_id"]
        while cursor is not None:
            page = result("manager", {**filters, "limit": 100, "before_id": cursor})
            ids = [row["id"] for row in page["items"]]
            self.assertTrue(ids and max(ids) < cursor)
            self.assertEqual(ids, sorted(ids, reverse=True))
            self.assertEqual(len(ids), len(set(ids)))
            self.assertFalse(set(got) & set(ids))
            got.extend(ids)
            new_cursor = page["next_before_id"]
            self.assertTrue(new_cursor is None or new_cursor == ids[-1] < cursor)
            cursor = new_cursor
        self.assertEqual(got, list(reversed(bulk)))
        self.assertNotIn(intervening, got)

        # Both dates are inclusive and q is a case-insensitive literal substring
        # across each field (including the numeric reference).
        for needle in ("HISTory AcTOR", "HISTORY INVENTORY", "HisTory AdjuSTment", "LiTeRaL", "780008"):
            found = result("manager", {"q": needle, "start": day, "end": day, "limit": 100})
            self.assertIn(intervening, [row["id"] for row in found["items"]])
            self.assertTrue(all(row["store_id"] == 1 for row in found["items"]))
        self.assertEqual([x["id"] for x in result("manager", {"q": "780001", "end": "2050-06-14"})["items"]], [older])
        self.assertEqual([x["id"] for x in result("manager", {"q": "780002", "start": "2050-06-16"})["items"]], [newer])
        empty = result("manager", {"q": "QA Foreign Actor"})
        self.assertEqual(empty["items"], [])
        self.assertIsNone(empty["next_before_id"])
        self.assertEqual(empty["options"], first["options"])
        self.assertEqual(result("admin", {"q": "' OR 1=1 --"})["items"], [])

        # The old list and direct detail have different purposes: detail can
        # reach a historical event absent from the latest-300 list.
        legacy = self.get("/audit", "manager")
        self.assertEqual(legacy.status_code, 200, legacy.text)
        self.assertEqual(len(legacy.json()), 300)
        self.assertTrue(all(row["store_id"] == 1 for row in legacy.json()))
        self.assertNotIn(bulk[0], [row["id"] for row in legacy.json()])
        detail = self.get(f"{path}/{bulk[0]}", "manager")
        self.assertEqual(detail.status_code, 200, detail.text)
        self.assertEqual(detail.json(), {"id": bulk[0], "store_id": 1, "actor": actor, "entity": entity,
                                         "ref": 750000, "action": action, "reason": reason, "created": early})

        # Platform admins retain existing aggregate visibility and may narrow
        # to a known store, including one that is inactive; managers cannot
        # override their session scope even with their own store's ID.
        for sid, event_id in ((2, foreign), (inactive, retired)):
            scoped = result("admin", {"store_id": sid, "q": "%_\\", "start": day, "end": day})
            self.assertEqual(scoped["filters"]["store_id"], str(sid))
            self.assertEqual([x["id"] for x in scoped["items"]], [event_id])
            self.assertIn("QA platform entity", scoped["options"]["entities"])
            self.assertIn(inactive, scoped["options"]["stores"])
            self.assertEqual(self.get(f"{path}/{event_id}", "admin").status_code, 200)
        aggregate = result("admin", {"q": "%_\\", "start": day, "end": day})
        self.assertTrue({intervening, foreign, retired, platform}.issubset(row["id"] for row in aggregate["items"]))
        self.assertNotIn(similar, [x["id"] for x in aggregate["items"]])
        self.assertEqual(self.get(f"{path}/{platform}", "admin").status_code, 200)
        self.assertEqual(result("manager2", {"q": "%_\\", "start": day, "end": day})["items"][0]["id"], foreign)
        for role, hidden in (("manager", foreign), ("manager", platform), ("manager", retired), ("manager2", bulk[0])):
            self.assertEqual(self.get(f"{path}/{hidden}", role).status_code, 404)
        self.assertEqual(self.get(f"{path}/999999", "admin").status_code, 404)
        for role in ("manager", "manager2"):
            for sid in (1, 2, inactive, ""):
                self.assertEqual(self.get(path, role, params={"store_id": sid}).status_code, 403)
        self.assertEqual(self.get(path, "admin", params={"store_id": 999999}).status_code, 404)
        for endpoint in (path, f"{path}/{bulk[0]}"):
            self.assertEqual(self.get(endpoint).status_code, 401)
            for role in ("staff", "farmer", "farmer2"):
                self.assertEqual(self.get(endpoint, role).status_code, 403)

        for key, invalid in (("limit", "0"), ("limit", "101"), ("limit", "1.5"),
                             ("before_id", "-1"), ("before_id", "x"), ("before_id", str(2**100)),
                             ("store_id", "0"), ("store_id", "1 OR 1=1"),
                             ("start", "2050-02-30"), ("end", "2050-W05-1"),
                             ("q", "q"*201), ("entity", "e"*101), ("action", "a"*101),
                             ("q", "x\x00y"), ("q", "x\ny"), ("unknown", "filter")):
            with self.subTest(key=key, invalid=invalid):
                self.assertEqual(self.get(path, "admin", params={key: invalid}).status_code, 422)
        for key, value in (("q", "literal"), ("entity", entity), ("action", action), ("store_id", "1"),
                           ("start", day), ("end", day), ("limit", "10"), ("before_id", str(intervening))):
            self.assertEqual(self.get(path, "admin", params=[(key, value), (key, value)]).status_code, 422)
        self.assertEqual(self.get(path, "admin", params={"start": "2050-06-16", "end": day}).status_code, 422)
        for invalid in ("0", "-1", "x", str(2**100)):
            self.assertEqual(self.get(f"{path}/{invalid}", "admin").status_code, 422)

    def test_bound_parameters_not_sql_interpolation(self):
        result = self.get("/listings", "farmer", params={"q": "' OR 1=1 --"})
        self.assertEqual(result.status_code, 200)
        self.assertEqual(result.json(), [])

    def test_idempotency_key_is_per_actor_and_payload(self):
        before = self.stock()
        payload = self.order_payload()
        a = self.post("/orders", "farmer", payload, "shared-actor-key")
        b = self.post("/orders", "farmer2", payload, "shared-actor-key")
        duplicate = self.post("/orders", "farmer", payload, "shared-actor-key")
        for result in (a, b, duplicate):
            self.assertEqual(result.status_code, 200, result.text)
        self.assertNotEqual(a.json()["id"], b.json()["id"])
        self.assertEqual(a.json()["id"], duplicate.json()["id"])
        self.assertEqual(self.stock()["available"], before["available"] - 2)
        self.assertEqual(
            self.post("/orders", "farmer", {**payload, "contact": "changed"}, "shared-actor-key").status_code,
            409,
        )
        for role, response in (("farmer", a), ("farmer2", b)):
            self.assertEqual(
                self.post(f"/orders/{response.json()['id']}/cancel", role,
                          {"reason": "cleanup"}, "shared-actor-cleanup").status_code, 200
            )
        self.assertEqual(self.stock()["available"], before["available"])

    def test_demo_login_is_local_only(self):
        result = self.post("/auth/demo-sign-in", None, {"role": "farmer"})
        self.assertEqual(result.status_code, 200)
        self.assertIn("token", result.json())
        self.assertEqual(self.post("/auth/demo-sign-in", None, {"role": "manager2"}).status_code, 422)
        # Verify production guard before any DB access; do not contact a remote database.
        with patch.object(app, "backend", return_value="supabase"):
            self.assertEqual(self.get("/config").json()["demo"], False)
            result = self.post("/auth/demo-sign-in", None, {"role": "admin"})
            self.assertEqual(result.status_code, 404)
            self.assertNotIn("token", result.json())

    def provision(self, role, email, store_id=None, actor="admin"):
        payload = {"name": "Isolated QA account", "email": email, "role": role,
                   "password": "QA-only-password-2026", "store_id": store_id}
        return self.post("/admin/users", actor, payload)

    def login(self, email, secret="QA-only-password-2026"):
        return self.client.post("/api/v1/auth/sign-in", json={"email": email, "password": secret})

    def patch_user(self, path, role, active):
        return self.client.patch(
            "/api/v1" + path, headers=self.auth[role], json={"active": active}
        )

    def test_throttling_persists_and_expires(self):
        email = "rate-limit-qa@demo.test"
        user = self.provision("farmer", email)
        self.assertEqual(user.status_code, 200, user.text)
        for index in range(6):
            with self.subTest(index=index):
                result = self.login(email, "incorrect-password")
                self.assertEqual(result.status_code, 401, result.text)
        result = self.login(email)
        self.assertEqual(result.status_code, 429)
        self.assertNotIn("token", result.json())
        # SQLite direct read is limited to a test fixture database; ensure counts were committed.
        with app.db() as c:
            buckets = app.rows(c, "SELECT key,count,window_start FROM auth_attempts WHERE count>=6")
        self.assertTrue(buckets)
        self.assertTrue(all(len(x["key"]) == 64 and email not in x["key"] for x in buckets))
        # Simulate elapsed window instead of sleeping or waiting 5 minutes.
        with app.db(True) as c:
            c.execute("UPDATE auth_attempts SET window_start=window_start-301 WHERE count>=6")
        self.assertEqual(self.login(email).status_code, 200)

    def test_provision_boundaries_and_no_secret_response(self):
        manager_payload = {"name": "Store one QA staff", "email": "staff-sponsored@demo.test",
                           "role": "admin", "store_id": 2, "password": "QA-only-password-2026"}
        self.assertEqual(self.post("/staff", "staff", manager_payload).status_code, 403)
        self.assertEqual(self.post("/admin/users", "manager", manager_payload).status_code, 403)
        staff = self.post("/staff", "manager", manager_payload)
        self.assertEqual(staff.status_code, 200, staff.text)
        # Malicious extra fields must not grant admin or create outside actor store.
        self.assertEqual(staff.json()["role"], "staff")
        self.assertEqual(staff.json()["store_id"], 1)
        self.assertNotIn("password", staff.text)
        self.assertNotIn("hash", staff.text)
        self.assertEqual(self.post("/staff", "manager", manager_payload).status_code, 409)
        self.assertEqual(self.provision("farmer", "invalid-scope@demo.test", 1).status_code, 422)
        self.assertEqual(self.provision("manager", "missing-store@demo.test").status_code, 422)

        other = self.provision("staff", "staff-store-two@demo.test", 2)
        self.assertEqual(other.status_code, 200, other.text)
        other_id = other.json()["id"]
        self.assertNotIn("password", other.text)
        self.assertNotIn("hash", other.text)
        self.assertNotIn(other_id, {u["id"] for u in self.get("/staff", "manager").json()})
        self.assertEqual(self.patch_user(f"/staff/{other_id}", "manager", 0).status_code, 404)
        self.assertEqual(self.patch_user(f"/staff/{other_id}", "staff", 0).status_code, 403)

    def test_user_status_revokes_sessions_permanently(self):
        email = "revocation-qa@demo.test"
        user = self.provision("staff", email, 1)
        self.assertEqual(user.status_code, 200, user.text)
        uid = user.json()["id"]
        login = self.login(email)
        self.assertEqual(login.status_code, 200, login.text)
        issued = {"Authorization": "Bearer " + login.json()["token"]}
        self.assertEqual(self.client.get("/api/v1/me", headers=issued).status_code, 200)
        self.assertEqual(self.patch_user(f"/staff/{uid}", "manager", 0).status_code, 200)
        self.assertEqual(self.client.get("/api/v1/me", headers=issued).status_code, 401)
        self.assertEqual(self.login(email).status_code, 401)
        self.assertEqual(self.patch_user(f"/staff/{uid}", "manager", 1).status_code, 200)
        # Re-enabling must not resurrect the old token.
        self.assertEqual(self.client.get("/api/v1/me", headers=issued).status_code, 401)
        self.assertEqual(self.login(email).status_code, 200)
        admin = self.get("/me", "admin").json()
        self.assertEqual(self.patch_user(f"/admin/users/{admin['id']}", "admin", 0).status_code, 409)

    def test_store_status_revokes_sessions_permanently(self):
        store_resp = self.post("/admin/stores", "admin", {"name": "QA isolated store", "location": "QA"})
        self.assertEqual(store_resp.status_code, 200, store_resp.text)
        sid = store_resp.json()["id"]
        email = "store-revocation-qa@demo.test"
        user = self.provision("manager", email, sid)
        self.assertEqual(user.status_code, 200, user.text)
        login = self.login(email)
        self.assertEqual(login.status_code, 200, login.text)
        issued = {"Authorization": "Bearer " + login.json()["token"]}
        self.assertEqual(
            self.patch_user(f"/admin/stores/{sid}", "manager", 0).status_code, 403
        )
        self.assertEqual(self.patch_user(f"/admin/stores/{sid}", "admin", 0).status_code, 200)
        self.assertEqual(self.client.get("/api/v1/me", headers=issued).status_code, 401)
        self.assertEqual(self.login(email).status_code, 401)
        self.assertEqual(self.patch_user(f"/admin/stores/{sid}", "admin", 1).status_code, 200)
        self.assertEqual(self.client.get("/api/v1/me", headers=issued).status_code, 401)
        self.assertEqual(self.login(email).status_code, 200)

    def test_inflight_revocation_blocks_mutation_and_idempotency_replay(self):
        # Capture a valid dependency result as if a worker were paused between
        # initial authentication and acquiring its operation transaction.
        email = "inflight-manager@demo.test"
        user = self.provision("manager", email, 1)
        self.assertEqual(user.status_code, 200, user.text)
        login = self.login(email)
        self.assertEqual(login.status_code, 200, login.text)
        identity = app.auth("Bearer " + login.json()["token"])
        payload = {"delta": 1, "reason": "inflight revocation fixture"}
        key = "inflight-existing-key"
        before = self.stock()
        self.assertEqual(app.adjustment(1, payload, identity, key)["on_hand"],
                         before["on_hand"] + 1)
        self.assertEqual(self.patch_user(f"/admin/users/{identity['id']}", "admin", 0).status_code, 200)
        after = self.stock()
        movements = self.get("/inventory/1/movements", "manager").json()
        for stale_key in (key, "inflight-uncommitted-key"):
            with self.subTest(key=stale_key):
                with self.assertRaises(HTTPException) as error:
                    app.adjustment(1, payload, identity, stale_key)
                self.assertEqual(error.exception.status_code, 401)
        with self.assertRaises(HTTPException) as error:
            app.inventory(identity)
        self.assertEqual(error.exception.status_code, 401)
        self.assertEqual(self.stock(), after)
        self.assertEqual(self.get("/inventory/1/movements", "manager").json(), movements)
        with app.db() as c:
            attempts = app.rows(c, "SELECT key FROM idempotency WHERE user_id=?", (identity["id"],))
        self.assertEqual(attempts, [{"key": key}])
        # Restore fixture stock with a different, still-authorized account.
        self.assertEqual(self.post("/inventory/1/adjust", "manager",
                                   {"delta": -1, "reason": "cleanup"},
                                   "inflight-restore").status_code, 200)

    def test_replayed_adjustments_and_order_actions_require_current_scope_and_role(self):
        # All data and assignment changes below are confined to the test DB.
        email = "replay-scope-manager@demo.test"
        account = self.provision("manager", email, 1)
        self.assertEqual(account.status_code, 200, account.text)
        uid = account.json()["id"]

        def login_as_actor():
            result = self.login(email)
            self.assertEqual(result.status_code, 200, result.text)
            return {"Authorization": "Bearer " + result.json()["token"]}

        issued = login_as_actor()

        def action(path, payload, key):
            return self.client.post("/api/v1" + path, json=payload,
                                    headers={**issued, "Idempotency-Key": key})

        new = self.post("/listings", "manager", {"name":"Replay scope seed fixture", "sku":"QA-REPLAY-SCOPE",
                        "category":"Seeds", "unit":"bag", "price":2500, "threshold":1})
        self.assertEqual(new.status_code, 200, new.text)
        lid = new.json()["id"]
        adjustment = (f"/inventory/{lid}/adjust", {"delta":4,"reason":"QA stock fixture"}, "replay-adjust")
        adjusted = action(*adjustment)
        self.assertEqual(adjusted.status_code, 200, adjusted.text)
        self.assertEqual(action(*adjustment).json(), adjusted.json())

        made = self.post("/orders", "farmer", self.order_payload(lid, 2), "replay-scope-order")
        self.assertEqual(made.status_code, 200, made.text)
        order = made.json()
        base = f"/orders/{order['id']}"
        operations = [
            (base+"/confirm", {}, "replay-confirm"),
            (base+"/prepare", {}, "replay-prepare"),
            (base+"/handover", {"notes":"Synthetic handover"}, "replay-handover"),
            (base+"/payment", {"payment_status":"Paid"}, "replay-payment"),
            (base+"/return", {"line_id":order["lines"][0]["id"],"qty":1,"reason":"QA return"}, "replay-return"),
        ]
        cancelled = self.post("/orders", "farmer", self.order_payload(lid,1), "replay-scope-cancel-order")
        self.assertEqual(cancelled.status_code, 200, cancelled.text)
        operations.append((f"/orders/{cancelled.json()['id']}/cancel", {"reason":"QA cancellation"}, "replay-cancel"))
        snapshots = {}
        for op in operations:
            result = action(*op)
            self.assertEqual(result.status_code, 200, result.text)
            snapshots[op[2]] = result.json()
        # Replay even after subsequent workflow transitions: status checks
        # are for fresh writes, not successful retries.
        for op in operations:
            self.assertEqual(action(*op).json(), snapshots[op[2]])

        def state():
            with app.db() as c:
                return {
                    "stock": app.one(c,"SELECT * FROM listings WHERE id=?",(lid,)),
                    "ledger": app.rows(c,"SELECT * FROM movements WHERE listing_id=? ORDER BY id",(lid,)),
                    "orders": app.rows(c,"SELECT * FROM orders WHERE id IN (?,?) ORDER BY id",
                                      (order["id"],cancelled.json()["id"])),
                    "lines": app.rows(c,"SELECT * FROM order_lines WHERE order_id IN (?,?) ORDER BY id",
                                     (order["id"],cancelled.json()["id"])),
                    "audit": app.rows(c,"SELECT * FROM audit WHERE actor=? ORDER BY id",("Isolated QA account",)),
                    "notifications": app.rows(c,"SELECT * FROM notifications ORDER BY id"),
                    "idempotency": app.rows(c,"SELECT * FROM idempotency WHERE user_id=? ORDER BY operation,key",(uid,)),
                }

        # Downgrading to staff removes write capabilities even though it
        # leaves read access to this store's orders and inventory.
        with app.db(True) as c:
            c.execute("UPDATE users SET role='staff' WHERE id=?",(uid,))
        issued = login_as_actor()
        baseline = state()
        for op in (adjustment, operations[4]):
            self.assertEqual(action(*op).status_code,403)
            self.assertEqual(action(op[0],op[1],op[2]+"-fresh").status_code,403)
        for op in operations[:4]+operations[5:]:
            self.assertEqual(action(*op).json(),snapshots[op[2]])
        self.assertEqual(state(),baseline)

        # The same actor with a different store cannot read an old cached
        # response, see whether its key matches, or post a new mutation.
        with app.db(True) as c:
            c.execute("UPDATE users SET role='manager',store_id=2 WHERE id=?",(uid,))
        issued = login_as_actor()
        baseline = state()
        for op in [adjustment]+operations:
            with self.subTest(path=op[0]):
                self.assertEqual(action(*op).status_code,404)
                self.assertEqual(action(op[0],{**op[1],"extra":"changed"},op[2]).status_code,404)
                self.assertEqual(action(op[0],op[1],op[2]+"-fresh").status_code,404)
        self.assertEqual(state(),baseline)

        # Moving to farmer cannot replay staff-only actions, nor cancel an
        # order owned by another farmer; platform admins have no such access.
        for role in ("farmer","admin"):
            with app.db(True) as c:
                c.execute("UPDATE users SET role=?,store_id=NULL WHERE id=?",(role,uid))
            issued=login_as_actor()
            baseline=state()
            for op in [adjustment]+operations[:5]:
                self.assertEqual(action(*op).status_code,403)
            self.assertEqual(action(*operations[5]).status_code,404 if role=="farmer" else 403)
            self.assertEqual(state(),baseline)

    def test_captured_session_cannot_act_after_scope_change_expiry_or_signout(self):
        email = "inflight-scope@demo.test"
        user = self.provision("manager", email, 1)
        self.assertEqual(user.status_code, 200, user.text)
        login = self.login(email)
        self.assertEqual(login.status_code, 200, login.text)
        identity = app.auth("Bearer " + login.json()["token"])
        baseline = self.stock()
        with app.db(True) as c:
            c.execute("UPDATE users SET store_id=2 WHERE id=?", (identity["id"],))
        with self.assertRaises(HTTPException) as error:
            app.adjustment(1, {"delta": 1, "reason": "stale scope"}, identity, "scope-race")
        self.assertEqual(error.exception.status_code, 401)
        with app.db(True) as c:
            c.execute("UPDATE users SET store_id=1 WHERE id=?", (identity["id"],))
            c.execute("UPDATE sessions SET expires=? WHERE token=?",
                      ("2000-01-01T00:00:00+00:00", identity["session"]))
        with self.assertRaises(HTTPException) as error:
            app.inventory(identity)
        self.assertEqual(error.exception.status_code, 401)
        login = self.login(email)
        self.assertEqual(login.status_code, 200, login.text)
        identity = app.auth("Bearer " + login.json()["token"])
        app.signout(identity)
        with self.assertRaises(HTTPException) as error:
            app.adjustment(1, {"delta": 1, "reason": "stale signout"}, identity, "signout-race")
        self.assertEqual(error.exception.status_code, 401)
        self.assertEqual(self.stock(), baseline)

    def test_password_change_authentication_validation_and_atomic_revocation(self):
        email="password-change-qa@demo.test"
        previous="QA-only-password-2026"
        replacement="QA-replacement-password-2026"
        account=self.provision("farmer",email)
        self.assertEqual(account.status_code,200,account.text)
        uid=account.json()["id"]
        first=self.login(email); second=self.login(email)
        self.assertEqual(first.status_code,200,first.text)
        self.assertEqual(second.status_code,200,second.text)
        headers={"Authorization":"Bearer "+first.json()["token"]}
        second_headers={"Authorization":"Bearer "+second.json()["token"]}
        path="/api/v1/auth/change-password"
        payload={"current_password":previous,"new_password":replacement}
        self.assertEqual(self.client.post(path,json=payload).status_code,401)
        for invalid in ({"new_password":"short"}, {"new_password":" " * 12},
                        {"new_password":previous},{"current_password":12},
                        {"user_id":1}, {"new_password":"x"*257}):
            result=self.client.post(path,headers=headers,json={**payload,**invalid})
            self.assertEqual(result.status_code,422,result.text)
            self.assertNotIn(previous,result.text)
            self.assertNotIn(replacement,result.text)
        with app.db() as c:
            before=app.one(c,"SELECT hash FROM users WHERE id=?",(uid,))["hash"]
        wrong=self.client.post(path,headers=headers,json={**payload,"current_password":"incorrect-fixture-password"})
        self.assertEqual(wrong.status_code,403,wrong.text)
        self.assertEqual(self.client.get("/api/v1/me",headers=headers).status_code,200)
        # A failure after changing the hash and deleting sessions must roll back both.
        with patch.object(app,"audit",side_effect=RuntimeError("synthetic audit failure")):
            failed=self.client.post(path,headers=headers,json=payload)
        self.assertEqual(failed.status_code,500)
        self.assertEqual(self.client.get("/api/v1/me",headers=second_headers).status_code,200)
        with app.db() as c:
            self.assertEqual(app.one(c,"SELECT hash FROM users WHERE id=?",(uid,))["hash"],before)
        result=self.client.post(path,headers=headers,json=payload)
        self.assertEqual(result.status_code,200,result.text)
        self.assertEqual(result.json(),{"ok":True})
        for issued in (headers,second_headers):
            self.assertEqual(self.client.get("/api/v1/me",headers=issued).status_code,401)
            self.assertEqual(self.client.post(path,headers=issued,json=payload).status_code,401)
        self.assertEqual(self.login(email,previous).status_code,401)
        fresh=self.login(email,replacement)
        self.assertEqual(fresh.status_code,200,fresh.text)
        self.assertEqual(self.get("/me","farmer").status_code,200)
        with app.db() as c:
            changed=app.one(c,"SELECT hash FROM users WHERE id=?",(uid,))["hash"]
            self.assertNotEqual(changed,before)
            self.assertEqual(len(changed.split("$")[0]),32)
            self.assertNotIn(replacement,changed)
            self.assertEqual(changed,app.password(replacement,changed.split("$")[0]))
            events=app.rows(c,"SELECT action,reason FROM audit WHERE entity='User' AND ref=? AND action='Password changed'",(uid,))
        self.assertEqual(events,[{"action":"Password changed","reason":""}])

    def test_competing_password_changes_only_one_wins(self):
        from concurrent.futures import ThreadPoolExecutor
        from threading import Barrier
        email="password-race-qa@demo.test"
        account=self.provision("farmer",email)
        self.assertEqual(account.status_code,200,account.text)
        headers=[{"Authorization":"Bearer "+self.login(email).json()["token"]} for _ in range(2)]
        barrier=Barrier(2)
        candidates=["QA-race-password-alpha","QA-race-password-bravo"]
        def change(i):
            barrier.wait(timeout=5)
            return self.client.post("/api/v1/auth/change-password",headers=headers[i],
                                    json={"current_password":"QA-only-password-2026","new_password":candidates[i]})
        with ThreadPoolExecutor(max_workers=2) as pool:
            results=list(pool.map(change,range(2)))
        self.assertEqual(sorted(x.status_code for x in results),[200,401])
        winner=next(i for i,x in enumerate(results) if x.status_code==200)
        self.assertEqual(self.login(email,candidates[winner]).status_code,200)
        self.assertEqual(self.login(email,candidates[1-winner]).status_code,401)
        for issued in headers:
            self.assertEqual(self.client.get("/api/v1/me",headers=issued).status_code,401)

    def test_password_change_throttles_across_sessions_and_recovers(self):
        email="password-throttle-qa@demo.test"
        account=self.provision("farmer",email)
        self.assertEqual(account.status_code,200,account.text)
        tokens=[self.login(email).json()["token"] for _ in range(2)]
        headers=[{"Authorization":"Bearer "+token} for token in tokens]
        path="/api/v1/auth/change-password"
        payload={"current_password":"not-the-password","new_password":"QA-replaced-credential"}
        for i in range(6):
            result=self.client.post(path,headers=headers[i%2],json=payload)
            self.assertEqual(result.status_code,403,result.text)
        payload["current_password"]="QA-only-password-2026"
        self.assertEqual(self.client.post(path,headers=headers[1],json=payload).status_code,429)
        self.assertEqual(self.client.get("/api/v1/me",headers=headers[0]).status_code,200)
        uid=account.json()["id"]
        attempt_key=app.hashlib.sha256(f"password-change:{uid}".encode()).hexdigest()
        with app.db(True) as c:
            self.assertEqual(app.one(c,"SELECT count FROM auth_attempts WHERE key=?",(attempt_key,))["count"],6)
            c.execute("UPDATE auth_attempts SET window_start=window_start-301 WHERE key=?",(attempt_key,))
        self.assertEqual(self.client.post(path,headers=headers[0],json=payload).status_code,200)
        with app.db() as c:
            self.assertIsNone(c.execute("SELECT 1 FROM auth_attempts WHERE key=?",(attempt_key,)).fetchone())
        self.assertEqual(self.login(email,"QA-replaced-credential").status_code,200)

    def test_invalid_password_is_not_echoed_in_validation_errors(self):
        secret_probe = "not-a-real-secret-" * 20
        result = self.login("farmer@demo.test", secret_probe)
        self.assertEqual(result.status_code, 422)
        self.assertNotIn(secret_probe, result.text)

    def test_supplier_maintenance_is_scoped_validated_and_preserves_purchases(self):
        def supplier_audit():
            with app.db() as c:
                return app.rows(c, "SELECT * FROM audit WHERE entity='Supplier' ORDER BY id")

        before = self.get("/suppliers", "manager").json()
        initial_audit = supplier_audit()
        create = {"name": "Security supplier QA", "lead_days": 3}
        invalid_create = (
            {**create, "name": " "}, {**create, "name": 42},
            {**create, "name": "x" * 501}, {**create, "contact": None},
            {**create, "contact": []}, {**create, "contact": "x" * 501},
            {**create, "lead_days": True}, {**create, "lead_days": "3"},
            {**create, "lead_days": -1}, {**create, "lead_days": 2_147_483_648},
            {**create, "store_id": 2}, {**create, "active": 0},
        )
        for payload in invalid_create:
            with self.subTest(create=payload):
                self.assertEqual(self.post("/suppliers", "manager", payload).status_code, 422)
        for role, code in ((None, 401), ("staff", 403), ("farmer", 403), ("admin", 403)):
            self.assertEqual(self.post("/suppliers", role, create).status_code, code)
        self.assertEqual(self.get("/suppliers", "manager").json(), before)
        self.assertEqual(supplier_audit(), initial_audit)

        created = self.post("/suppliers", "manager", create)
        self.assertEqual(created.status_code, 200, created.text)
        sid = created.json()["id"]
        path = f"/suppliers/{sid}"
        self.assertNotIn(sid, {s["id"] for s in self.get("/suppliers", "manager2").json()})
        def supplier():
            return next(x for x in self.get("/suppliers", "manager").json() if x["id"] == sid)
        def snapshot(row):
            return {k: row[k] for k in ("name", "contact", "lead_days", "active")}
        def patch_supplier(payload, role="manager"):
            return self.client.patch("/api/v1" + path, headers=self.auth.get(role, {}), json=payload)

        original = snapshot(supplier())
        self.assertEqual(original, {"name": create["name"], "contact": "", "lead_days": 3, "active": 1})
        audit_after_create = supplier_audit()
        updated = {"name": "Security supplier updated QA", "contact": "Synthetic contact",
                   "lead_days": 0, "active": 0}
        change = {**updated, "expected": original}
        for role, code in ((None, 401), ("staff", 403), ("farmer", 403), ("admin", 403), ("manager2", 404)):
            with self.subTest(role=role):
                self.assertEqual(patch_supplier(change, role).status_code, code)
        malformed = (
            {k: v for k, v in change.items() if k != "expected"},
            {k: v for k, v in change.items() if k != "contact"},
            {**change, "name": " "}, {**change, "contact": None},
            {**change, "lead_days": 1.0}, {**change, "active": True},
            {**change, "active": 2}, {**change, "store_id": 2},
            {**change, "expected": {"name": original["name"]}},
            {**change, "expected": {**original, "active": True}},
            {**change, "expected": {**original, "unknown": 1}},
        )
        for payload in malformed:
            with self.subTest(update=payload):
                self.assertEqual(patch_supplier(payload).status_code, 422)
        self.assertEqual(snapshot(supplier()), original)
        self.assertEqual(supplier_audit(), audit_after_create)

        unchanged = patch_supplier({**original, "expected": original})
        self.assertEqual(unchanged.status_code, 200, unchanged.text)
        self.assertEqual(snapshot(unchanged.json()), original)
        self.assertEqual(supplier_audit(), audit_after_create)
        product = self.post("/listings", "manager", {"sku": "QA-SUPPLIER-MAINT", "name": "QA seeds",
                        "category": "Seeds", "unit": "bag", "price": 50, "threshold": 1})
        self.assertEqual(product.status_code, 200, product.text)
        purchase = {"supplier_id": sid, "listing_id": product.json()["id"], "qty": 3,
                    "cost": 25, "eta": "2027-01-01"}
        po = self.post("/purchase-orders", "manager", purchase)
        self.assertEqual(po.status_code, 200, po.text)
        po_path = f"/purchase-orders/{po.json()['id']}"

        # A historical SQLite row can have a raw NULL contact, unlike the
        # canonical PostgreSQL schema. Preserve its optimistic snapshot and
        # let the same-store manager repair it without losing PO continuity.
        legacy = {**original, "contact": None}
        legacy_change = {**updated, "expected": legacy}
        self.assertEqual(patch_supplier(legacy_change).status_code, 409)
        with app.db(True) as c:
            c.execute("UPDATE suppliers SET contact=NULL WHERE id=? AND store_id=?", (sid, 1))
        self.assertEqual(snapshot(supplier()), legacy)
        self.assertEqual(self.get(po_path, "manager").json()["supplier_id"], sid)
        self.assertEqual(patch_supplier(change).status_code, 409)
        for role, code in ((None, 401), ("staff", 403), ("farmer", 403), ("admin", 403), ("manager2", 404)):
            with self.subTest(legacy_role=role):
                self.assertEqual(patch_supplier(legacy_change, role).status_code, code)
        for invalid in ([], {}, True, 0, "x" * 501):
            with self.subTest(invalid_snapshot_contact=invalid):
                self.assertEqual(patch_supplier({**legacy_change, "expected": {**legacy, "contact": invalid}}).status_code, 422)
        self.assertEqual(patch_supplier({**legacy_change, "contact": None}).status_code, 422)
        self.assertEqual(snapshot(supplier()), legacy)
        self.assertEqual(supplier_audit(), audit_after_create)

        change = legacy_change
        edited = patch_supplier(change)
        self.assertEqual(edited.status_code, 200, edited.text)
        self.assertEqual(snapshot(edited.json()), updated)
        self.assertEqual((edited.json()["id"], edited.json()["store_id"]), (sid, 1))
        self.assertEqual(len(supplier_audit()), len(audit_after_create) + 1)
        after_edit = supplier_audit()
        stale = patch_supplier({**change, "lead_days": 8})
        self.assertEqual(stale.status_code, 409, stale.text)
        self.assertEqual(snapshot(supplier()), updated)
        self.assertEqual(supplier_audit(), after_edit)

        # Historical POs retain their supplier ID and remain operational even
        # though the supplier is unavailable to new purchase drafts.
        blocked = self.post("/purchase-orders", "manager", purchase)
        self.assertEqual(blocked.status_code, 404, blocked.text)
        detail = self.get(po_path, "manager").json()
        self.assertEqual((detail["supplier_id"], detail["supplier"], detail["status"]),
                         (sid, updated["name"], "Draft"))
        approved = self.post(po_path + "/approve", "manager", {})
        self.assertEqual(approved.status_code, 200, approved.text)
        received = self.post(po_path + "/receipts", "staff", {"accepted": 3}, "supplier-maint-receipt")
        self.assertEqual(received.status_code, 200, received.text)
        historical = self.get(po_path, "manager").json()
        self.assertEqual((historical["supplier_id"], historical["status"], historical["received"]),
                         (sid, "Received", 3))
        self.assertTrue(historical["history_reconciled"])
        self.assertEqual(self.get(po_path, "manager2").status_code, 404)

        reactivated = patch_supplier({**updated, "active": 1, "expected": updated})
        self.assertEqual(reactivated.status_code, 200, reactivated.text)
        self.assertEqual(reactivated.json()["active"], 1)
        new_po = self.post("/purchase-orders", "manager", purchase)
        self.assertEqual(new_po.status_code, 200, new_po.text)
        self.assertEqual(new_po.json()["supplier_id"], sid)

    def test_listing_creation_key_is_atomic_and_scope_bound(self):
        from concurrent.futures import ThreadPoolExecutor
        marker="QA-LISTING-KEY-20261228"
        payload={"sku":marker,"name":marker+" seed","category":"Seeds","unit":"bag","price":1234,"threshold":3}
        key="qa-listing-key-replay"
        with app.db(True) as c:
            uid=app.insert_id(c,"INSERT INTO users(name,email,hash,role,store_id) VALUES(?,?,?,?,?)",
                ("QA listing actor","qa-keyed-listing@demo.test",app.password("QA-only-password-2026"),"manager",1))
        def cleanup():
            with app.db(True) as c:
                for row in app.rows(c,"SELECT id FROM listings WHERE sku=?",(marker,)):
                    c.execute("DELETE FROM movements WHERE listing_id=?",(row["id"],))
                    c.execute("DELETE FROM audit WHERE entity IN ('Listing','Inventory') AND ref=?",(row["id"],))
                    c.execute("DELETE FROM listings WHERE id=?",(row["id"],))
                c.execute("DELETE FROM notifications WHERE user_id=? OR message LIKE ?",(uid,"%"+marker+"%"))
                c.execute("DELETE FROM idempotency WHERE user_id=? OR (operation='listing-create' AND key=?)",(uid,key))
                c.execute("DELETE FROM sessions WHERE user_id=?",(uid,))
                c.execute("DELETE FROM users WHERE id=?",(uid,))
        self.addCleanup(cleanup)
        logged=self.login("qa-keyed-listing@demo.test")
        self.assertEqual(logged.status_code,200,logged.text)
        auth={"Authorization":"Bearer "+logged.json()["token"]}
        def create(data=payload,k=key,headers=auth):
            return self.client.post("/api/v1/listings",headers={**headers,"Idempotency-Key":k},json=data)
        def snapshot():
            with app.db() as c:
                return {table:app.rows(c,f"SELECT * FROM {table} ORDER BY id") for table in
                    ("listings","audit","movements","notifications")} | {"idempotency":app.rows(c,"SELECT * FROM idempotency ORDER BY user_id,operation,key")}
        before=snapshot()
        for invalid in (""," ","x"*151):
            self.assertEqual(create(k=invalid).status_code,422)
        for data in ({"store_id":2},{"on_hand":5},{"price":True},{"threshold":-1},{"sku":" "}):
            self.assertEqual(create({**payload,**data}).status_code,422)
        for role,status in ((None,401),("staff",403),("farmer",403),("admin",403)):
            self.assertEqual(self.post("/listings",role,payload,key).status_code,status)
        self.assertEqual(snapshot(),before)
        with ThreadPoolExecutor(max_workers=2) as pool:
            results=list(pool.map(lambda _:create(),range(2)))
        for r in results:self.assertEqual(r.status_code,200,r.text)
        ack=results[0].json();lid=ack["id"]
        self.assertEqual(results[1].json(),ack)
        self.assertEqual(ack,{"id":lid,"store_id":1,**payload,"active":1,"on_hand":0,"reserved":0,"available":0,"request_key":key})
        after=snapshot()
        for table in ("listings","audit","idempotency"):
            self.assertEqual(len(after[table]),len(before[table])+1,table)
        self.assertEqual(after["movements"],before["movements"])
        notices=[row for row in after["notifications"] if marker in row["message"]]
        with app.db() as c:
            recipients={row["id"] for row in app.rows(c,"SELECT id FROM users WHERE store_id=1 AND role IN ('manager','staff') AND active=1")}
        self.assertEqual({row["user_id"] for row in notices},recipients)
        self.assertEqual(len(notices),len(recipients))
        self.assertEqual(create({**payload,"name":"  "+payload["name"]+"  ","sku":" "+marker+" "}).json(),ack)
        self.assertEqual(create({**payload,"threshold":4}).status_code,409)
        self.assertEqual(create(k="new-key-same-sku").status_code,409)
        self.assertEqual(snapshot(),after)
        # Stored receipt must still reference a listing in the actor's store.
        with app.db(True) as c:c.execute("UPDATE listings SET store_id=2 WHERE id=?",(lid,))
        moved=snapshot()
        self.assertEqual(create().status_code,404)
        self.assertEqual(snapshot(),moved)
        with app.db(True) as c:c.execute("UPDATE listings SET store_id=1 WHERE id=?",(lid,))
        foreign=self.post("/listings","manager2",payload,key)
        self.assertEqual(foreign.status_code,200,foreign.text)
        self.assertNotEqual(foreign.json()["id"],lid)
        self.assertEqual(foreign.json()["store_id"],2)
        for role,store_id,active,status in (("staff",1,1,403),("manager",2,1,409),("manager",1,0,401)):
            with app.db(True) as c:c.execute("UPDATE users SET role=?,store_id=?,active=? WHERE id=?",(role,store_id,active,uid))
            scoped=snapshot()
            denied=create()
            self.assertEqual(denied.status_code,status,denied.text)
            self.assertNotIn("id",denied.json())
            self.assertEqual(snapshot(),scoped)
        with app.db(True) as c:c.execute("UPDATE users SET active=1 WHERE id=?",(uid,))
        adjustment=self.client.post(f"/api/v1/inventory/{lid}/adjust",headers={**auth,"Idempotency-Key":"qa-listing-key-opening"},
            json={"delta":8,"reason":"QA original receipt survives stock change"})
        self.assertEqual(adjustment.status_code,200,adjustment.text)
        path=f"/api/v1/listings/{lid}"
        expected={"price":1234,"threshold":3,"active":1}
        guarded={"price":2000,"threshold":4,"active":1,"expected":expected}
        unchanged=snapshot()
        for invalid in (None,{}, {**expected,"price":True},{**expected,"threshold":-1},
                        {**expected,"active":True},{**expected,"store_id":1}):
            self.assertEqual(self.client.patch(path,headers=auth,json={**guarded,"expected":invalid}).status_code,422)
        self.assertEqual(self.client.patch(path,headers=auth,json={**guarded,"on_hand":99}).status_code,422)
        for role,status in (("manager2",404),("staff",403),("farmer",403),("admin",403)):
            self.assertEqual(self.client.patch(path,headers=self.auth[role],json=guarded).status_code,status)
        self.assertEqual(snapshot(),unchanged)
        # Stock changed since creation, but the editable snapshot did not.
        # Only one competing edit may commit against the old snapshot.
        with ThreadPoolExecutor(max_workers=2) as pool:
            competing=list(pool.map(lambda price:self.client.patch(path,headers=auth,json={**guarded,"price":price}),(2000,2001)))
        self.assertEqual(sorted(r.status_code for r in competing),[200,409])
        winner=next(r.json() for r in competing if r.status_code==200)
        self.assertEqual((winner["on_hand"],winner["reserved"],winner["threshold"]),(8,0,4))
        self.assertIn("Listing changed since",next(r.json()["detail"] for r in competing if r.status_code==409))
        after_guard=snapshot()
        self.assertEqual(len(after_guard["audit"]),len(unchanged["audit"])+1)
        for table in ("movements","notifications","idempotency"):
            self.assertEqual(after_guard[table],unchanged[table])
        self.assertEqual(self.client.patch(path,headers=auth,json={**guarded,"active":0}).status_code,409)
        winning_fields={k:winner[k] for k in expected}
        noop=self.client.patch(path,headers=auth,json={**winning_fields,"expected":winning_fields})
        self.assertEqual(noop.status_code,200,noop.text)
        self.assertEqual(snapshot(),after_guard)
        # Compatibility for older partial PATCH callers.
        edited=self.client.patch(path,headers=auth,json={"price":2000,"threshold":4})
        self.assertEqual(edited.status_code,200,edited.text)
        after_edit=snapshot()
        self.assertEqual(create().json(),ack)
        self.assertEqual(snapshot(),after_edit)
        current=next(x for x in self.get("/inventory","manager").json() if x["id"]==lid)
        self.assertEqual((current["on_hand"],current["price"]),(8,2000))

    def test_supplier_creation_key_is_durable_normalized_and_authorized(self):
        import json
        from concurrent.futures import ThreadPoolExecutor

        prefix = "QA keyed supplier "
        key = "qa-supplier-create-original"
        another_key = "qa-supplier-create-distinct"
        payload = {"name": prefix + "partner", "contact": "Synthetic contact", "lead_days": 3}
        with app.db(True) as c:
            uid = app.insert_id(c, "INSERT INTO users(name,email,hash,role,store_id) VALUES(?,?,?,?,?)",
                                ("QA keyed supplier actor", "qa-keyed-supplier@demo.test",
                                 app.password("QA-only-password-2026"), "manager", 1))

        def cleanup():
            with app.db(True) as c:
                for row in app.rows(c, "SELECT id FROM suppliers WHERE name LIKE ?", (prefix + "%",)):
                    c.execute("DELETE FROM audit WHERE entity='Supplier' AND ref=?", (row["id"],))
                c.execute("DELETE FROM suppliers WHERE name LIKE ?", (prefix + "%",))
                c.execute("DELETE FROM idempotency WHERE user_id=? OR (operation='supplier-create' AND key IN (?,?))",
                          (uid, key, another_key))
                c.execute("DELETE FROM sessions WHERE user_id=?", (uid,))
                c.execute("DELETE FROM users WHERE id=?", (uid,))
        self.addCleanup(cleanup)

        logged = self.login("qa-keyed-supplier@demo.test")
        self.assertEqual(logged.status_code, 200, logged.text)
        auth = {"Authorization": "Bearer " + logged.json()["token"]}
        def keyed(data=payload, request_key=key, headers=auth):
            return self.client.post("/api/v1/suppliers", headers={**headers, "Idempotency-Key": request_key}, json=data)

        def snapshot():
            with app.db() as c:
                return {table: app.rows(c, f"SELECT * FROM {table} ORDER BY id")
                        for table in ("suppliers", "audit", "pos", "receipts", "movements", "listings")} | {
                    "idempotency": app.rows(c, "SELECT * FROM idempotency ORDER BY user_id,operation,key")}

        receipt_path = "/api/v1/suppliers/creation-receipt"
        def lookup(request_key=key, headers=auth, **kwargs):
            return self.client.get(receipt_path,headers={**headers,"Idempotency-Key":request_key},**kwargs)
        before = snapshot()
        self.assertEqual(lookup().status_code,404)
        self.assertEqual(self.client.get(receipt_path,headers=auth).status_code,422)
        self.assertEqual(self.client.get(receipt_path,headers=[*auth.items(),("Idempotency-Key",key),("Idempotency-Key",another_key)]).status_code,422)
        self.assertEqual(lookup(params={"store_id":2}).status_code,422)
        for bad_key in ("", " ", "x" * 151):
            self.assertEqual(keyed(request_key=bad_key).status_code, 422)
            self.assertEqual(lookup(request_key=bad_key).status_code,422)
        for role,expected in ((None,401),("admin",403),("staff",403),("farmer",403)):
            self.assertEqual(lookup(headers=self.auth.get(role,{})).status_code,expected)
        for invalid in ({"name":" "}, {"contact":None}, {"lead_days":True}, {"lead_days":-1}, {"active":0}, {"store_id":2}):
            self.assertEqual(keyed({**payload, **invalid}).status_code, 422)
        for role, expected in ((None,401),("staff",403),("farmer",403),("admin",403)):
            self.assertEqual(self.post("/suppliers", role, payload, key).status_code, expected)
        self.assertEqual(snapshot(), before)

        # Parallel same-key requests both acknowledge exactly one committed
        # supplier and audit event, even if an original response was lost.
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda _: keyed(), range(2)))
        for response in results:
            self.assertEqual(response.status_code, 200, response.text)
        ack = results[0].json()
        sid = ack["id"]
        self.assertEqual(ack, {"id":sid, "request_key":key})
        self.assertEqual(results[1].json(), ack)
        after = snapshot()
        for table in ("pos","receipts","movements","listings"):
            self.assertEqual(after[table], before[table])
        for table in ("suppliers","audit","idempotency"):
            self.assertEqual(len(after[table]), len(before[table])+1, table)
        self.assertEqual(after["suppliers"][-1], {"id":sid,"store_id":1,**payload,"active":1})
        self.assertEqual((after["audit"][-1]["entity"],after["audit"][-1]["ref"],after["audit"][-1]["action"]),
                         ("Supplier",sid,"Created"))
        stored = next(r for r in after["idempotency"] if r["user_id"]==uid and r["operation"]=="supplier-create" and r["key"]==key)
        self.assertEqual(json.loads(stored["response"]),ack)
        receipt = lookup()
        self.assertEqual(receipt.status_code,200,receipt.text)
        self.assertEqual(receipt.json(),ack)
        self.assertEqual(receipt.headers.get("cache-control"),"no-store")
        self.assertEqual(lookup(headers=self.auth["manager"]).status_code,404)
        self.assertEqual(lookup(headers=self.auth["manager2"]).status_code,404)
        self.assertEqual(lookup(request_key="absent-key").status_code,404)
        self.assertEqual(snapshot(),after)
        self.assertEqual(keyed({"lead_days":3,"contact":"  Synthetic contact  ","name":"  "+payload["name"]+"  "}).json(),ack)
        for fields in ({"name":prefix+"another"}, {"contact":"Changed"}, {"lead_days":4}):
            denied = keyed({**payload, **fields})
            self.assertEqual(denied.status_code, 409, denied.text)
            self.assertNotIn("id", denied.json())
        self.assertEqual(snapshot(),after)

        # Independent managers cannot replay another actor's receipt. A
        # different key intentionally creates a distinct same-name supplier.
        same_name = keyed(request_key=another_key)
        foreign = self.post("/suppliers","manager2",payload,key)
        for response, expected_key in ((same_name,another_key),(foreign,key)):
            self.assertEqual(response.status_code,200,response.text)
            self.assertEqual(set(response.json()),{"id","request_key"})
            self.assertEqual(response.json()["request_key"],expected_key)
        self.assertEqual(len({sid,same_name.json()["id"],foreign.json()["id"]}),3)
        self.assertNotIn(foreign.json()["id"],[r["id"] for r in self.get("/suppliers","manager").json()])
        self.assertNotIn(sid,[r["id"] for r in self.get("/suppliers","manager2").json()])
        self.assertEqual(lookup(headers=self.auth["manager2"]).json(),foreign.json())
        self.assertEqual(lookup().json(),ack)
        self.assertEqual(lookup(request_key=another_key).json(),same_name.json())

        def denied(expected):
            baseline = snapshot()
            response = keyed()
            self.assertEqual(response.status_code, expected, response.text)
            self.assertNotIn("id", response.json())
            self.assertEqual(snapshot(), baseline)
        with app.db(True) as c:
            c.execute("UPDATE users SET role='staff' WHERE id=?", (uid,))
        denied(403)
        self.assertEqual(lookup().status_code,403)
        with app.db(True) as c:
            c.execute("UPDATE users SET role='manager',store_id=2 WHERE id=?", (uid,))
        denied(409)
        self.assertEqual(lookup().status_code,404)
        with app.db(True) as c:
            c.execute("UPDATE users SET store_id=1,active=0 WHERE id=?", (uid,))
        denied(401)
        self.assertEqual(lookup().status_code,401)
        with app.db(True) as c:
            c.execute("UPDATE users SET active=1 WHERE id=?", (uid,))
        self.assertEqual(keyed().json(),ack)
        self.assertEqual(lookup().json(),ack)
        with app.db(True) as c:
            c.execute("UPDATE suppliers SET active=0,contact=? WHERE id=?",("Changed synthetic contact",sid))
            c.execute("UPDATE idempotency SET response=? WHERE user_id=? AND operation='supplier-create' AND key=?",
                      (json.dumps({**ack,"payload":"not permitted"}),uid,key))
        self.assertEqual(lookup().status_code,404)
        with app.db(True) as c:
            c.execute("UPDATE idempotency SET response=? WHERE user_id=? AND operation='supplier-create' AND key=?",
                      (json.dumps(ack),uid,key))
        receipt=lookup()
        self.assertEqual(receipt.status_code,200,receipt.text)
        self.assertEqual(receipt.json(),ack)
        self.assertNotIn("Changed synthetic contact",receipt.text)

        # The original fields may subsequently be edited, including soft
        # deactivation. A replay returns the original creation receipt but
        # never recreates/rewrites the supplier or its mutable fields.
        expected = {**payload, "contact":"Changed synthetic contact", "active":0}
        update = {**expected,"contact":"Updated contact","active":0}
        edited = self.client.patch(f"/api/v1/suppliers/{sid}",headers=auth,json={**update,"expected":expected})
        self.assertEqual(edited.status_code,200,edited.text)
        after_edit = snapshot()
        self.assertEqual(keyed().json(),ack)
        self.assertEqual(snapshot(),after_edit)
        self.assertEqual(next(row for row in self.get("/suppliers","manager").json() if row["id"]==sid),
                         {"id":sid,"store_id":1,**update})

        # Simulate out-of-band re-scope of a previously created row in the
        # disposable fixture. A cached receipt must not disclose its ID.
        with app.db(True) as c:
            c.execute("UPDATE suppliers SET store_id=2 WHERE id=?", (sid,))
        denied(404)
        self.assertEqual(lookup().status_code,404)
        with app.db(True) as c:
            c.execute("UPDATE suppliers SET store_id=1 WHERE id=?", (sid,))
        self.assertEqual(keyed().json(),ack)

        # The existing unkeyed contract remains backward compatible.
        legacy = self.post("/suppliers","manager",{**payload,"name":prefix+"legacy"})
        self.assertEqual(legacy.status_code,200,legacy.text)
        self.assertEqual(set(legacy.json()),{"id"})
        self.assertNotEqual(legacy.json()["id"],sid)

    def test_supplier_legacy_null_contact_can_be_repaired_to_blank(self):
        # Simulate an existing local legacy row, not an API or production
        # capability to write NULL. Blank text and NULL are distinct snapshots.
        with app.db(True) as c:
            sid = app.insert_id(c, "INSERT INTO suppliers(store_id,name,contact,lead_days) VALUES(?,?,?,?)",
                                (1, "Legacy blank contact QA", None, 1))
        path = f"/api/v1/suppliers/{sid}"
        raw = {"name": "Legacy blank contact QA", "contact": None, "lead_days": 1, "active": 1}
        blank = {**raw, "contact": ""}
        def current():
            row = next(x for x in self.get("/suppliers", "manager").json() if x["id"] == sid)
            return {k: row[k] for k in raw}
        def audit_for_supplier():
            with app.db() as c:
                return app.rows(c, "SELECT * FROM audit WHERE entity='Supplier' AND ref=? ORDER BY id", (sid,))
        def edit(payload):
            return self.client.patch(path, headers=self.auth["manager"], json=payload)
        self.assertEqual(current(), raw)
        before = audit_for_supplier()
        invalid = edit({**blank, "expected": blank})
        self.assertEqual(invalid.status_code, 409, invalid.text)
        self.assertEqual(current(), raw)
        self.assertEqual(audit_for_supplier(), before)
        repaired = edit({**blank, "expected": raw})
        self.assertEqual(repaired.status_code, 200, repaired.text)
        self.assertEqual((repaired.json()["id"], repaired.json()["store_id"]), (sid, 1))
        self.assertEqual(current(), blank)
        after = audit_for_supplier()
        self.assertEqual(len(after), len(before) + 1)
        self.assertEqual(edit({**blank, "lead_days": 2, "expected": raw}).status_code, 409)
        self.assertEqual(edit({**blank, "expected": blank}).status_code, 200)
        self.assertEqual(current(), blank)
        self.assertEqual(audit_for_supplier(), after)

    def test_oversized_path_ids_and_invalid_status_rejected(self):
        invalid_id = 2**100
        for path in (f"/inventory/{invalid_id}/movements",):
            self.assert_client_error(self.get(path, "manager"))
        for path in (f"/purchase-orders/{invalid_id}/approve", f"/orders/{invalid_id}/confirm"):
            self.assert_client_error(self.post(path, "manager", {}, "huge-id"))
        original = self.stock()
        for inval in (True, 1.0, {}, []):
            response = self.client.patch(
                "/api/v1/listings/1", headers=self.auth["manager"], json={"active": inval}
            )
            self.assert_client_error(response)
        self.assertEqual(self.stock()["active"], original["active"])

    def test_return_requires_strict_line_id_without_mutating_stock(self):
        order_resp = self.post("/orders", "farmer", self.order_payload(), "return-id-check")
        self.assertEqual(order_resp.status_code, 200, order_resp.text)
        order = order_resp.json()
        for action in ("confirm", "prepare", "handover"):
            result = self.post(f"/orders/{order['id']}/{action}", "staff", {}, "return-id-lifecycle")
            self.assertEqual(result.status_code, 200, result.text)
        before = self.stock()
        line_id = order["lines"][0]["id"]
        response = self.post(
            f"/orders/{order['id']}/return", "manager",
            {"line_id": float(line_id), "qty": 1, "reason": "invalid ID type"}, "return-id-invalid",
        )
        self.assert_client_error(response)
        self.assertEqual(self.stock()["on_hand"], before["on_hand"])
        response = self.post(
            f"/orders/{order['id']}/return", "manager",
            {"line_id": line_id, "qty": 1, "reason": "valid ID cleanup"}, "return-id-valid",
        )
        self.assertEqual(response.status_code, 200, response.text)

    def test_sensitive_responses_no_store_and_browser_policy(self):
        result = self.get("/me", "admin")
        self.assertEqual(result.status_code, 200)
        self.assertIn("no-store", result.headers.get("cache-control", ""))
        self.assertEqual(result.headers.get("x-content-type-options"), "nosniff")
        self.assertEqual(result.headers.get("x-frame-options"), "DENY")
        self.assertIn("script-src 'self'", result.headers.get("content-security-policy", ""))
        result = self.client.get("/")
        self.assertEqual(result.status_code, 200)
        self.assertNotIn("AgriDemo!2026", result.text)
        script = self.client.get("/static/app.js")
        self.assertEqual(script.status_code, 200)
        self.assertNotIn("AgriDemo!2026", script.text)
