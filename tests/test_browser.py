"""Opt-in, real Chromium acceptance smoke tests against a disposable SQLite app.

No remote URL is accepted. No production database or credentials are used.
The workflow explicitly enables these tests; missing Chromium then fails rather
than silently skipping the browser gate.
"""
import os
import csv
import json
import secrets
import re
import sqlite3
from urllib.parse import parse_qs, urlsplit
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from urllib.error import URLError
from urllib.request import build_opener, ProxyHandler

ROOT = Path(__file__).resolve().parents[1]


@unittest.skipUnless(os.environ.get("AGRIGROW_BROWSER_TEST") == "1",
                     "Enable the separate Chromium acceptance gate")
class BrowserAcceptance(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from playwright.sync_api import sync_playwright, expect
        cls.expect = staticmethod(expect)
        sandbox = tempfile.TemporaryDirectory(prefix="agrigrow-browser-")
        cls.addClassCleanup(sandbox.cleanup)
        env = os.environ.copy()
        for name in ("DATABASE_URL", "VERCEL"):
            env.pop(name, None)
        # This path always belongs to this test's temporary loopback server.
        cls.fixture_db = Path(sandbox.name) / "browser.db"
        env.update(AGRIGROW_DB_BACKEND="sqlite", AGRIGROW_ENV="development",
                   AGRIGROW_DB=str(cls.fixture_db))
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        cls.url = f"http://127.0.0.1:{port}"
        log = open(Path(sandbox.name) / "server.log", "w+")
        cls.addClassCleanup(log.close)
        process = subprocess.Popen(
            [sys.executable, "-m", "uvicorn", "app:app", "--host", "127.0.0.1",
             "--port", str(port), "--log-level", "warning"],
            cwd=ROOT, env=env, stdout=log, stderr=subprocess.STDOUT,
        )

        def stop_server():
            process.terminate()
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=10)
        cls.addClassCleanup(stop_server)
        opener = build_opener(ProxyHandler({}))
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            if process.poll() is not None:
                break
            try:
                with opener.open(cls.url + "/api/v1/health", timeout=1) as r:
                    if r.status == 200 and b'"database":"sqlite"' in r.read():
                        break
            except (URLError, TimeoutError):
                time.sleep(.15)
        else:
            raise RuntimeError("Disposable SQLite browser server did not become ready")
        if process.poll() is not None:
            log.seek(0)
            raise RuntimeError("Disposable server exited: " + log.read())
        pw = sync_playwright().start()
        cls.addClassCleanup(pw.stop)
        cls.browser = pw.chromium.launch()
        cls.addClassCleanup(cls.browser.close)

    def start_role(self, role, width):
        page = self.browser.new_page(viewport={"width": width, "height": 900})
        self.addCleanup(page.close)
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        self.addCleanup(lambda: self.assertEqual(errors, [], "Uncaught browser errors"))
        page.goto(self.url + "/#/sign-in")
        self.expect(page.get_by_role("heading", name="Sign in", exact=True)).to_be_visible()
        self.no_page_overflow(page)
        page.locator(f'[data-act="demo:{role}"]').click()
        self.ready(page)
        return page

    def ready(self, page, heading=None):
        main = page.locator("#main:not([aria-busy='true'])")
        self.expect(main.locator("h1")).to_be_visible(timeout=10000)
        self.expect(main.locator(".workspace-error")).to_have_count(0)
        if heading is not None:
            self.expect(main.locator("h1")).to_have_text(heading)
        self.no_page_overflow(page)

    def no_page_overflow(self, page):
        width = page.evaluate("() => ({viewport: innerWidth, document: document.documentElement.scrollWidth})")
        if width["document"] > width["viewport"] + 1:
            # Report likely layout sources without weakening the overflow assertion.
            overflowing = page.evaluate("""() => [...document.querySelectorAll('#app *')]
              .filter(el => !el.closest('.tablebox') && el.getBoundingClientRect().right > innerWidth + 1)
              .slice(0, 12).map(el => ({tag: el.tagName, id: el.id, classes: el.className,
                right: Math.round(el.getBoundingClientRect().right)}))""")
            self.fail(f"Horizontal document overflow on {page.url}: {width}; {overflowing}")

    def go(self, page, name, width):
        if page.locator(".farmer-shell").count():
            nav = page.locator(".farmer-bottom-nav" if width <= 850 else ".farmer-desktop-nav")
        else:
            if width <= 850:
                page.get_by_role("button", name="Open navigation", exact=True).click()
            nav = page.locator("#sidebar")
        nav.locator(f'[data-act="nav:{name}"]').click()
        self.expect(nav.locator(f'[data-act="nav:{name}"]')).to_have_attribute("aria-current", "page")
        self.ready(page)

    def test_adjustment_acknowledgement_requires_verified_inventory_and_ledger(self):
        # A real manager writes only to this suite's disposable SQLite server.
        # The isolated listing and one original movement make retention and
        # duplicate prevention observable independently of other scenarios.
        manager = self.start_role("manager", 390)
        prefix = "QA-S06-" + secrets.token_hex(4)
        name = prefix + " product"
        reason = prefix + " recount"
        original_reason = prefix + " opening"
        headers = {"Authorization": "Bearer " + manager.evaluate("sessionStorage.getItem('agri_token')")}

        def get(path):
            response = manager.request.get(self.url + "/api/v1" + path, headers=headers)
            self.assertEqual(response.status, 200)
            return response.json()

        me = get("/me")
        with sqlite3.connect(self.fixture_db) as db:
            listing_id = db.execute(
                "INSERT INTO listings(store_id,sku,name,category,unit,price,on_hand,reserved,threshold,active) "
                "VALUES(?,?,?,?,?,?,?,?,?,1)",
                (me["store_id"], prefix, name, "Tools", "piece", 1000, 8, 2, 1),
            ).lastrowid
            original_id = db.execute(
                "INSERT INTO movements(listing_id,delta,kind,source,actor,reason,created) VALUES(?,?,?,?,?,?,?)",
                (listing_id, 8, "Opening", "QA fixture", "System", original_reason, "2026-06-19T16:05:00+00:00"),
            ).lastrowid

        def clean():
            with sqlite3.connect(self.fixture_db) as db:
                db.execute("PRAGMA foreign_keys=ON")
                db.execute("DELETE FROM idempotency WHERE operation=?", (f"adjust:{listing_id}",))
                db.execute("DELETE FROM audit WHERE entity='Inventory' AND ref=?", (listing_id,))
                db.execute("DELETE FROM movements WHERE listing_id=?", (listing_id,))
                db.execute("DELETE FROM listings WHERE id=?", (listing_id,))
        self.addCleanup(clean)

        manager.goto(self.url + f"/#/inventory-detail/{listing_id}")
        self.ready(manager, name)
        main = manager.locator("#main")
        ledger_path = f"/api/v1/inventory/{listing_id}/movements"
        adjust_path = f"/api/v1/inventory/{listing_id}/adjust"
        ledger_pattern, adjust_pattern = "**" + ledger_path, "**" + adjust_path
        old_movements = get(f"/inventory/{listing_id}/movements")
        self.assertEqual([row["id"] for row in old_movements], [original_id])

        # Even when the listing detail was successfully read, the adjustment
        # form must obtain its own current independent ledger baseline.
        blocked_reads = []
        def unavailable_ledger(route):
            blocked_reads.append(route.request.url)
            route.fulfill(status=503, json={"detail": "Synthetic baseline ledger unavailable"})

        manager.route(ledger_pattern, unavailable_ledger)
        try:
            manager.get_by_role("button", name="Adjust stock", exact=True).click()
            self.expect(main.locator("h1")).to_be_visible()
            self.expect(main.locator("#mg-adjust-form")).to_have_count(0)
            self.expect(main.get_by_role("button", name="Retry adjustment", exact=True)).to_be_visible()
            self.assertTrue(blocked_reads)
        finally:
            manager.unroute(ledger_pattern, unavailable_ledger)
        main.get_by_role("button", name="Retry adjustment", exact=True).click()
        self.ready(manager, "Adjust stock")

        # A definitive rejection of a first submission must not lock the
        # editor into recovery or change stock. The subsequent new attempt
        # must use a new key, even with the exact same values.
        rejected = []
        def reject_initial(route):
            rejected.append((route.request.headers.get("idempotency-key"), route.request.post_data))
            route.fulfill(status=409, json={"detail": "Synthetic initial rejection"})

        manager.get_by_label("Quantity", exact=True).fill("3")
        manager.get_by_label("Adjustment reason").fill("  " + reason + "  ")
        manager.route(adjust_pattern, reject_initial)
        try:
            manager.get_by_role("button", name="Post adjustment", exact=True).click()
            self.ready(manager, name)
            self.expect(manager.get_by_role("button", name="Recover adjustment", exact=True)).to_have_count(0)
            self.assertEqual(len(rejected), 1)
        finally:
            manager.unroute(adjust_pattern, reject_initial)
        self.assertEqual(get(f"/inventory/{listing_id}/movements"), old_movements)

        # The first real operation commits, but its listing acknowledgement
        # references the wrong listing. A valid replay with tampered fresh
        # history, then a synthetic 409 replay, must preserve the original
        # key/body and prevent fresh requests until the real replay verifies.
        attempts, valid_values, tampered_reads = [], [], []
        tamper_next_ledger = [False]

        def adjustment(route):
            request = route.request
            attempts.append((request.headers.get("idempotency-key"), request.post_data))
            attempt = len(attempts)
            if attempt == 3:
                route.fulfill(status=409, json={"detail": "Synthetic rejected replay"})
                return
            response = route.fetch()
            self.assertEqual(response.status, 200)
            actual = response.json()
            valid_values.append(actual)
            if attempt == 1:
                route.fulfill(response=response, json={**actual, "id": listing_id + 100000})
            elif attempt == 2:
                tamper_next_ledger[0] = True
                route.fulfill(response=response)
            else:
                route.fulfill(response=response)

        def ledger(route):
            if not tamper_next_ledger[0]:
                route.continue_()
                return
            tamper_next_ledger[0] = False
            response = route.fetch()
            actual = response.json()
            self.assertEqual(response.status, 200)
            self.assertEqual(len(actual), 2)
            # Valid schema and original history, but the newly recorded
            # movement's reason cannot corroborate the submitted values.
            tampered = [{**row, "reason": "Incorrect fresh ledger reason"} if row["kind"] == "Adjustment"
                        else row for row in actual]
            tampered_reads.append(True)
            route.fulfill(response=response, json=tampered)

        manager.route(adjust_pattern, adjustment)
        manager.route(ledger_pattern, ledger)
        try:
            manager.get_by_role("button", name="Adjust stock", exact=True).click()
            self.ready(manager, "Adjust stock")
            manager.get_by_label("Quantity", exact=True).fill("3")
            manager.get_by_label("Adjustment reason").fill("  " + reason + "  ")
            manager.get_by_role("button", name="Post adjustment", exact=True).click()
            for attempt in (1, 2, 3):
                self.ready(manager, name)
                self.assertEqual(len(attempts), attempt)
                self.expect(main.get_by_role("button", name="Adjust stock", exact=True)).to_have_count(0)
                self.expect(manager.locator("#toast")).not_to_contain_text("Adjustment acknowledged")
                self.expect(main.locator(".mg-stat").filter(has_text="On hand").locator("strong")).to_have_text("11")
                main.get_by_role("button", name="Recover adjustment", exact=True).click()
                self.ready(manager, "Adjust stock")
                self.expect(manager.get_by_label("Quantity", exact=True)).to_have_value("3")
                self.expect(manager.get_by_label("Quantity", exact=True)).to_be_disabled()
                self.expect(manager.get_by_label("Adjustment reason")).to_have_value("  " + reason + "  ")
                self.expect(manager.get_by_label("Adjustment reason")).to_be_disabled()
                manager.get_by_role("button", name="Retry same adjustment", exact=True).click()
            self.ready(manager, name)
            self.assertEqual(len(attempts), 4)
            self.assertEqual(len(valid_values), 3)
            self.assertEqual(tampered_reads, [True])
            self.assertTrue(attempts[0][0])
            self.assertNotEqual(rejected[0][0], attempts[0][0])
            self.assertTrue(all(attempt == attempts[0] for attempt in attempts))
            self.assertTrue(all(value == valid_values[0] for value in valid_values))
            self.expect(main.get_by_role("button", name="Recover adjustment", exact=True)).to_have_count(0)
            self.expect(main.get_by_role("button", name="Adjust stock", exact=True)).to_be_visible()
            self.expect(main.locator("tbody tr").filter(has_text=reason)).to_have_count(1)
            self.expect(main.locator("tbody tr").filter(has_text=original_reason)).to_have_count(1)
        finally:
            manager.unroute(adjust_pattern, adjustment)
            manager.unroute(ledger_pattern, ledger)

        detail = next(row for row in get("/inventory") if row["id"] == listing_id)
        self.assertEqual((detail["on_hand"], detail["reserved"], detail["available"]), (11, 2, 9))
        movements = get(f"/inventory/{listing_id}/movements")
        self.assertEqual(len(movements), 2)
        self.assertEqual(movements[1:], old_movements)
        actual = movements[0]
        self.assertEqual((actual["kind"], actual["source"], actual["delta"], actual["reason"], actual["actor"]),
                         ("Adjustment", "Manual", 3, reason, me["name"]))
        with sqlite3.connect(self.fixture_db) as db:
            self.assertEqual(db.execute(
                "SELECT COUNT(*) FROM idempotency WHERE operation=?", (f"adjust:{listing_id}",)
            ).fetchone()[0], 1)
            self.assertEqual(db.execute(
                "SELECT COUNT(*) FROM audit WHERE entity='Inventory' AND ref=? AND action='Adjusted'", (listing_id,)
            ).fetchone()[0], 1)

        # The same store staff role can read the real history but cannot find
        # manager write controls or reach a stock adjustment form.
        staff = self.start_role("staff", 390)
        staff.goto(self.url + f"/#/stock-adjustment/{listing_id}")
        self.ready(staff, name)
        self.expect(staff.locator("#mg-adjust-form")).to_have_count(0)
        self.expect(staff.get_by_role("button", name="Adjust stock", exact=True)).to_have_count(0)
        self.expect(staff.locator("#main tbody tr").filter(has_text=reason)).to_have_count(1)

    def test_adjustment_review_scoped_history_paging_and_ledger_recovery(self):
        # Seed historical read-only acceptance fixtures in this browser suite's
        # disposable loopback SQLite file. The browser must never write stock
        # or audit records; the manager's server-authorized history is real.
        manager = self.start_role("manager", 390)
        headers = {"Authorization": "Bearer " + manager.evaluate("sessionStorage.getItem('agri_token')")}

        def get(path):
            response = manager.request.get(self.url + "/api/v1" + path, headers=headers)
            self.assertEqual(response.status, 200)
            return response.json()

        inventory = get("/inventory")
        self.assertTrue(inventory)
        own_store = get("/me")["store_id"]
        listing = inventory[0]
        self.assertEqual(listing["store_id"], own_store)
        listing_id = listing["id"]
        prefix = "QA-S07-" + secrets.token_hex(4)
        stamp = "2026-06-19T16:05:00+00:00"
        with sqlite3.connect(self.fixture_db) as db:
            foreign_store = db.execute("SELECT id FROM stores WHERE id<>? LIMIT 1", (own_store,)).fetchone()[0]
            unknown_id = db.execute("SELECT MAX(id) FROM listings").fetchone()[0] + 1000
            matching = [
                (own_store, prefix + " actor", "Inventory", unknown_id if i == 0 else listing_id,
                 "Adjusted", f"{prefix} adjustment {i:02d}", stamp)
                for i in range(52)
            ]
            # A newer matching event outside the requested UTC date range;
            # also flood the legacy latest-300 list with irrelevant events.
            decoys = [
                (own_store, prefix + " actor", "Inventory", listing_id, "Adjusted",
                 prefix + " out of range", "2026-06-20T00:00:00+00:00"),
                (foreign_store, prefix + " foreign actor", "Inventory", listing_id, "Adjusted",
                 prefix + " foreign record", stamp),
                (own_store, prefix + " actor", "Inventory", listing_id, "Reserved",
                 prefix + " other inventory action", stamp),
            ] + [
                (own_store, prefix + " actor", "User", listing_id, "Adjusted",
                 f"{prefix} nonmatching {i:03d}", stamp) for i in range(305)
            ]
            db.executemany("INSERT INTO audit(store_id,actor,entity,ref,action,reason,created) VALUES(?,?,?,?,?,?,?)",
                           matching + decoys)
            count_before = db.execute("SELECT COUNT(*) FROM audit WHERE actor LIKE ?", (prefix + "%",)).fetchone()[0]
            stock_before = db.execute("SELECT id,on_hand,reserved FROM listings ORDER BY id").fetchall()
            movements_before = db.execute("SELECT COUNT(*) FROM movements").fetchone()[0]

        def cleanup():
            with sqlite3.connect(self.fixture_db) as db:
                db.execute("DELETE FROM audit WHERE actor LIKE ?", (prefix + "%",))
        self.addCleanup(cleanup)
        self.assertFalse(any(str(r.get("reason") or "").startswith(prefix + " adjustment ") for r in get("/audit")))

        fixed = "/audit/history?entity=Inventory&action=Adjusted&limit=50"
        filtered = fixed + f"&q={prefix}&start=2026-06-19&end=2026-06-19"
        first = get(filtered)
        self.assertEqual(len(first["items"]), 50)
        before_id = first["next_before_id"]
        self.assertIsNotNone(before_id)
        second = get(filtered + f"&before_id={before_id}")
        self.assertEqual(len(second["items"]), 2)
        self.assertIsNone(second["next_before_id"])
        self.assertFalse({r["id"] for r in first["items"]} & {r["id"] for r in second["items"]})

        requests = []
        manager.on("request", lambda req: requests.append(req) if "/api/v1/" in req.url else None)
        main = manager.locator("#main")
        rows = main.locator('[data-mg-table="adjustment-review"] tbody tr')
        form = main.locator("#mg-adjustment-review-form")

        def is_history(response):
            return urlsplit(response.url).path == "/api/v1/audit/history" and response.status == 200

        def assert_request(response, **extra):
            query = parse_qs(urlsplit(response.url).query)
            expected = {"entity": ["Inventory"], "action": ["Adjusted"], "limit": ["50"]}
            expected.update({k: [str(v)] for k, v in extra.items()})
            self.assertEqual(query, expected)

        filters = {"q": prefix, "start": "2026-06-19", "end": "2026-06-19"}

        def assert_page(number, expected):
            self.ready(manager, "Adjustment review")
            count = len(expected["items"])
            self.expect(rows).to_have_count(count)
            suffix = "record" if count == 1 else "records"
            self.expect(main).to_contain_text(f"Page {number} · {count} {suffix} on this page")
            # Verify exact server order without coupling to private event IDs
            # (a listing ID is repeated by design; the reason is distinctive).
            for index, event in enumerate(expected["items"]):
                self.expect(rows.nth(index)).to_contain_text(event["reason"])
            for excluded in ("foreign record", "other inventory action", "out of range", "nonmatching"):
                self.expect(main).not_to_contain_text(prefix + " " + excluded)
            self.expect(main.get_by_role("button", name=re.compile("^(Approve|Reject)( |$)"))).to_have_count(0)

        with manager.expect_response(is_history) as initial:
            self.go(manager, "Adjustment review", 390)
        assert_request(initial.value)
        self.expect(main).to_contain_text("Pending approvals")
        self.expect(main.get_by_role("button", name=re.compile("^(Approve|Reject)( |$)"))).to_have_count(0)
        self.expect(form.locator('select[name="store_id"]')).to_have_count(0)
        form.get_by_label("Actor, listing ID or reason").fill(prefix)
        form.get_by_label("From (UTC)").fill("2026-06-19")
        form.get_by_label("Through (UTC)").fill("2026-06-19")
        with manager.expect_response(is_history) as applied:
            form.get_by_role("button", name="Apply filters", exact=True).click()
        assert_request(applied.value, **filters)
        assert_page(1, first)
        for width in (360, 390, 768, 1440):
            manager.set_viewport_size({"width": width, "height": 900})
            self.no_page_overflow(manager)

        # Simulate a mismatched audit response containing a foreign event.
        # It must render neither stale rows nor foreign details, and retry
        # must preserve the originally requested older-page cursor.
        pattern = "**/api/v1/audit/history?*"

        def bad_history(route):
            reply = route.fetch().json()
            reply["items"][0] = {**reply["items"][0], "store_id": foreign_store,
                                   "reason": prefix + " invalid foreign payload"}
            route.fulfill(json=reply)
        manager.route(pattern, bad_history)
        try:
            manager.get_by_role("button", name="Older adjustments", exact=True).click()
            self.expect(main.get_by_role("button", name="Retry history", exact=True)).to_be_visible()
            self.expect(rows).to_have_count(0)
            self.expect(main.locator('[data-act^="mg-adjustment-ledger:"]')).to_have_count(0)
            self.expect(main).not_to_contain_text(prefix + " invalid foreign payload")
        finally:
            manager.unroute(pattern, bad_history)
        with manager.expect_response(is_history) as retry:
            manager.get_by_role("button", name="Retry history", exact=True).click()
        assert_request(retry.value, **filters, before_id=before_id)
        assert_page(2, second)

        # Only the listing present in the independently verified store
        # inventory has a ledger link. A historical missing listing still
        # remains in the audit result without an invented name or actions.
        self.expect(main.locator(f'[data-act="mg-adjustment-ledger:{listing_id}"]')).to_have_count(1)
        self.expect(main.locator(f'[data-act="mg-adjustment-ledger:{unknown_id}"]')).to_have_count(0)
        self.expect(rows.filter(has_text=prefix + " adjustment 00")).to_contain_text(f"#{unknown_id}")
        ledger_pattern = f"**/api/v1/inventory/{listing_id}/movements"

        def bad_ledger(route):
            # A valid JSON movement for the wrong listing must never pass the
            # linked ledger's independent verification.
            reply = route.fetch().json()
            self.assertTrue(reply)
            route.fulfill(json=[{**reply[0], "listing_id": unknown_id,
                                 "reason": prefix + " mismatched movement"}])
        manager.route(ledger_pattern, bad_ledger)
        try:
            main.get_by_role("button", name=f"View ledger for listing #{listing_id}", exact=True).click()
            self.ready(manager, listing["name"])
            self.expect(main.locator(".mg-ledger-error")).to_contain_text("Movement history unavailable")
            self.expect(main).not_to_contain_text(prefix + " mismatched movement")
            self.expect(main.locator('[data-mg-table="movements"] tbody tr')).to_have_count(0)
            self.expect(main.locator(".mg-stat").filter(has_text="On hand").locator("strong")).to_have_text(f'{listing["on_hand"]:,}')
        finally:
            manager.unroute(ledger_pattern, bad_ledger)
        with manager.expect_response(lambda r: urlsplit(r.url).path == f"/api/v1/inventory/{listing_id}/movements" and r.status == 200):
            main.get_by_role("button", name="Retry ledger", exact=True).click()
        self.ready(manager, listing["name"])
        self.expect(main).to_contain_text("Stock movement ledger")
        with manager.expect_response(is_history) as returned:
            main.get_by_role("button", name=re.compile("Adjustment review")).click()
        assert_request(returned.value, **filters, before_id=before_id)
        assert_page(2, second)
        self.expect(form.get_by_label("Actor, listing ID or reason")).to_have_value(prefix)

        # Inventory failure must not erase valid audit records or render
        # stale links. Recover independently on the currently applied page.
        inventory_pattern = "**/api/v1/inventory"

        def unavailable_inventory(route):
            route.fulfill(status=503, json={"detail": "Synthetic QA listing failure"})
        manager.route(inventory_pattern, unavailable_inventory)
        try:
            manager.get_by_role("button", name="Newer adjustments", exact=True).click()
            self.expect(main.get_by_role("button", name="Retry listing links", exact=True)).to_be_visible()
            self.expect(main).to_contain_text("Ledger links unavailable")
            assert_page(1, first)
            self.expect(main.locator('[data-act^="mg-adjustment-ledger:"]')).to_have_count(0)
        finally:
            manager.unroute(inventory_pattern, unavailable_inventory)
        manager.get_by_role("button", name="Retry listing links", exact=True).click()
        assert_page(1, first)
        self.expect(main.locator(f'[data-act="mg-adjustment-ledger:{listing_id}"]')).to_have_count(50)

        with manager.expect_response(is_history) as older:
            manager.get_by_role("button", name="Older adjustments", exact=True).click()
        assert_request(older.value, **filters, before_id=before_id)
        assert_page(2, second)
        with manager.expect_response(is_history) as refreshed:
            manager.get_by_role("button", name="Refresh history", exact=True).click()
        assert_request(refreshed.value, **filters)
        assert_page(1, first)
        n_before = len([r for r in requests if urlsplit(r.url).path == "/api/v1/audit/history"])
        form.get_by_label("From (UTC)").fill("2026-06-20")
        form.get_by_role("button", name="Apply filters", exact=True).click()
        self.expect(main.locator("#mg-adjustment-review-error")).to_contain_text("date range")
        self.assertEqual(len([r for r in requests if urlsplit(r.url).path == "/api/v1/audit/history"]), n_before)
        self.expect(rows).to_have_count(50)
        form.get_by_label("From (UTC)").fill("2026-06-19")
        form.get_by_label("Actor, listing ID or reason").fill(prefix + " no such record")
        with manager.expect_response(is_history) as empty:
            form.get_by_role("button", name="Apply filters", exact=True).click()
        assert_request(empty.value, **{**filters, "q": prefix + " no such record"})
        self.ready(manager, "Adjustment review")
        self.expect(main).to_contain_text("No matching posted adjustments.")
        self.expect(main.get_by_role("button", name="Retry history", exact=True)).to_have_count(0)
        with manager.expect_response(is_history) as cleared:
            form.get_by_role("button", name="Clear filters", exact=True).click()
        assert_request(cleared.value)
        self.ready(manager, "Adjustment review")
        self.expect(form.get_by_label("Actor, listing ID or reason")).to_have_value("")
        self.assertFalse(any(urlsplit(r.url).path == "/api/v1/audit" for r in requests))
        self.assertTrue(all(r.method == "GET" for r in requests))
        with sqlite3.connect(self.fixture_db) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM audit WHERE actor LIKE ?", (prefix + "%",)).fetchone()[0], count_before)
            self.assertEqual(db.execute("SELECT id,on_hand,reserved FROM listings ORDER BY id").fetchall(), stock_before)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM movements").fetchone()[0], movements_before)

        # The screen is not exposed in staff or platform-admin navigation.
        for role in ("staff", "admin"):
            denied = self.start_role(role, 390)
            self.expect(denied.locator('#sidebar [data-act="nav:Adjustment review"]')).to_have_count(0)
            denied.goto(self.url + "/#/adjustment-review")
            self.ready(denied)
            self.expect(denied.get_by_role("heading", name="Adjustment review", exact=True)).to_have_count(0)

    def test_farmer_history_pagination_and_mobile_order_detail(self):
        # Read-only frontend acceptance using isolated records in the disposable
        # loopback SQLite database. No order, payment, return, or stock mutation
        # is submitted by the browser; fixtures are removed even after failure.
        page = self.start_role("farmer", 390)
        token = page.evaluate("sessionStorage.getItem('agri_token')")
        headers = {"Authorization": "Bearer " + token}
        user = page.request.get(self.url + "/api/v1/me", headers=headers).json()
        prefix = "QA-HISTORY-" + secrets.token_hex(5)
        ids = []
        with sqlite3.connect(self.fixture_db) as db:
            foreign_user = db.execute(
                "INSERT INTO users(name,email,hash,role,active) VALUES(?,?,?,?,?)",
                (prefix + " other", prefix.lower() + "@example.invalid",
                 "fixture-not-a-valid-password-hash", "farmer", 1),
            ).lastrowid
            statuses = ["Completed", "Cancelled", "Confirmed", "Submitted", "Ready"] * 3
            for index in range(14):
                store_id, listing_id = (1, 1) if index % 2 == 0 else (2, 7)
                status = statuses[index]
                fulfillment = "Delivery" if index % 3 == 1 else "Pickup"
                payment_status = "Paid" if index % 2 else "Unpaid"
                stamp = ("2026-12-19T16:00:00+00:00" if index % 2 == 0
                         else "2026-12-19T15:59:59+00:00")
                oid = db.execute(
                    "INSERT INTO orders(store_id,farmer_id,status,fulfillment,payment_method,"
                    "payment_status,contact,address,total,created,updated,completed_at,notes) "
                    "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (store_id, user["id"] if index < 13 else foreign_user,
                     status, fulfillment, "Cash", payment_status, "Synthetic test contact",
                     "Synthetic delivery address" if fulfillment == "Delivery" else "",
                     20002, stamp, stamp, stamp if status == "Completed" else None, ""),
                ).lastrowid
                ids.append(oid)
                db.execute(
                    "INSERT INTO order_lines(order_id,listing_id,name,sku,unit,qty,price,returned) "
                    "VALUES(?,?,?,?,?,?,?,?)",
                    (oid, listing_id, f"{prefix} {index}", f"{prefix}-{index}", "pack",
                     2, 10001, 1 if index == 0 else 0),
                )

        def cleanup():
            with sqlite3.connect(self.fixture_db) as db:
                for oid in ids:
                    db.execute("DELETE FROM order_lines WHERE order_id=?", (oid,))
                    db.execute("DELETE FROM orders WHERE id=?", (oid,))
                db.execute("DELETE FROM users WHERE id=?", (foreign_user,))
        self.addCleanup(cleanup)

        response = page.request.get(self.url + "/api/v1/orders", headers=headers)
        self.assertEqual(response.status, 200)
        actual = response.json()
        self.assertTrue(all(row["farmer_id"] == user["id"] for row in actual))
        self.assertNotIn(ids[-1], [row["id"] for row in actual])
        writes, reads = [], []
        history_path, legacy_path = "/api/v1/orders/history", "/api/v1/orders"

        def track(req):
            path = urlsplit(req.url).path
            if path.startswith(legacy_path):
                if req.method == "GET":
                    reads.append((path, parse_qs(urlsplit(req.url).query)))
                elif req.method in ("POST", "PATCH", "DELETE"):
                    writes.append(req.url)

        page.on("request", track)
        self.go(page, "Orders", 390)
        self.ready(page, "Order history")
        shortcuts = page.locator(".ou-history-counts")
        for status in ("", "Submitted", "Confirmed", "Ready", "Completed", "Cancelled"):
            card = shortcuts.locator(f'[data-ou-status="{status}"]')
            qty = sum(1 for row in actual if not status or row["status"] == status)
            self.expect(card.locator("strong")).to_have_text(f"{qty:,}")
        filters = page.locator("#ou-filters")
        filters.locator('[name="q"]').fill(prefix)
        rows = page.locator("#ou-results .ou-order-row")
        count = page.locator("#ou-results-count")
        self.expect(rows).to_have_count(10)
        self.expect(count).to_contain_text("Showing 1–10 of 13 matching orders")

        def visible_ids():
            return rows.locator('button[data-act^="order:"]').evaluate_all(
                "(buttons) => buttons.map(button => Number(button.dataset.act.split(':')[1]))")

        self.assertEqual(visible_ids(), list(reversed(ids[:13]))[:10])
        self.expect(page.get_by_role("button", name=f"View ORD-{ids[-1]:04d}", exact=True)).to_have_count(0)
        pager = page.get_by_role("navigation", name="Order history pages")
        self.expect(pager.get_by_role("button", name="Previous")).to_be_disabled()
        pager.get_by_role("button", name="Next").press("Enter")
        self.expect(rows).to_have_count(3)
        self.expect(count).to_contain_text("Showing 11–13 of 13 matching orders")
        self.assertEqual(visible_ids(), list(reversed(ids[:13]))[10:])
        self.expect(count).to_be_focused()
        self.expect(pager.get_by_role("button", name="Next")).to_be_disabled()
        self.assertTrue(reads)
        self.assertTrue(all(path == history_path for path, _ in reads), reads)
        self.assertTrue(any(query.get("search") == [prefix] and query.get("page") == ["2"]
                            for _, query in reads), reads)
        oid = ids[0]
        ref = f"ORD-{oid:04d}"
        detail_path = f"{legacy_path}/{oid}"
        reads.clear()
        page.get_by_role("button", name=f"View {ref}", exact=True).click()
        self.ready(page, ref)
        self.assertEqual(reads, [(detail_path, {})])
        self.expect(page.locator(".ou-farmer-items")).to_contain_text("₱100.01")
        self.expect(page.locator(".ou-farmer-items")).to_contain_text("₱200.02")
        self.expect(page.locator(".ou-farmer-items")).to_contain_text("Accepted returns")
        self.expect(page.locator(".ou-detail-left .tablebox")).to_have_count(0)
        self.expect(page.locator(".ou-detail-right")).to_contain_text("Contact the store to ask about a return")
        self.expect(page.locator(".ou-timeline [aria-current='step']")).to_contain_text("Completed")
        self.expect(page.get_by_role("button", name="Cancel order", exact=True)).to_have_count(0)
        self.expect(page.get_by_role("button", name="Record return", exact=True)).to_have_count(0)
        for width in (360, 390, 768, 1440):
            page.set_viewport_size({"width": width, "height": 900})
            self.no_page_overflow(page)
        page.get_by_role("button", name="Refresh status", exact=True).press("Enter")
        self.ready(page, ref)
        self.expect(page.get_by_role("button", name="Refresh status", exact=True)).to_be_focused()
        self.assertEqual(reads, [(detail_path, {}), (detail_path, {})])

        # Even another genuine, internally consistent order for this same
        # farmer is not a valid answer to the selected-object request. Never
        # render foreign IDs, wrong ownership, malformed lines or extra fields.
        main = page.locator("#main")
        detail_pattern = "**" + detail_path
        other_owned = next(o for o in actual if o["id"] == ids[1])
        selected = next(o for o in actual if o["id"] == oid)
        malformed = (
            other_owned,
            {**selected, "farmer_id": foreign_user},
            {**selected, "lines": [{**selected["lines"][0], "qty": 99}]},
            {**selected, "unexpected_private_field": "Synthetic private marker"},
        )
        for invalid in malformed:
            def bad_detail(route):
                route.fulfill(status=200, json=invalid)
            page.route(detail_pattern, bad_detail)
            try:
                page.get_by_role("button", name="Refresh status", exact=True).click()
                self.expect(main.locator(".workspace-error")).to_contain_text("Order data unavailable")
                self.expect(main.locator(".ou-detail-grid")).to_have_count(0)
                self.expect(main.locator('#ou-operation-form')).to_have_count(0)
                self.expect(main).not_to_contain_text(f"ORD-{ids[1]:04d}")
                self.expect(main).not_to_contain_text("Synthetic private marker")
            finally:
                page.unroute(detail_pattern, bad_detail)
            before_retry = len(reads)
            page.get_by_role("button", name="Retry", exact=True).click()
            self.ready(page, ref)
            self.assertEqual(reads[before_retry:], [(detail_path, {})])
        self.assertTrue(all(path == detail_path for path, _ in reads), reads)

        # A direct link to someone else's order and a nonexistent reference
        # are indistinguishable under the actual SQLite HTTP authorization.
        error_messages = []
        for missing_id in (ids[-1], 2147483647):
            denied_path = f"{legacy_path}/{missing_id}"
            with page.expect_response(lambda response: urlsplit(response.url).path == denied_path) as pending:
                page.goto(self.url + f"/#/order-detail/{missing_id}")
            self.assertEqual(pending.value.status, 404)
            error_messages.append(pending.value.json())
            self.ready(page, "Order unavailable")
            self.expect(main.locator(".ou-detail-grid")).to_have_count(0)
            self.expect(main.locator("#ou-operation-form")).to_have_count(0)
            self.expect(main).not_to_contain_text(f"ORD-{missing_id:04d}")
        self.assertEqual(error_messages[0], error_messages[1])
        self.assertFalse(any(path == legacy_path for path, _ in reads), reads)
        page.get_by_role("button", name="Back to orders", exact=True).click()
        self.ready(page, "Order history")
        self.expect(count).to_contain_text("Showing 11–13 of 13 matching orders")
        reads.clear()
        page.set_viewport_size({"width": 390, "height": 900})
        shortcuts.locator('[data-ou-status="Confirmed"]').click()
        self.expect(filters.locator('[name="status"]')).to_have_value("Confirmed")
        self.expect(shortcuts.locator('[data-ou-status="Confirmed"]')).to_have_attribute("aria-pressed", "true")
        self.expect(rows).to_have_count(3)
        self.expect(count).to_contain_text("3 matching orders")
        self.expect(pager).to_have_count(0)
        shortcuts.locator('[data-ou-status=""]').click()
        self.expect(filters.locator('[name="status"]')).to_have_value("")
        self.expect(count).to_contain_text("Showing 1–10 of 13 matching orders")
        filters.locator('[name="from"]').fill("2026-12-20")
        filters.locator('[name="to"]').fill("2026-12-20")
        self.expect(rows).to_have_count(7)
        filters.locator('[name="to"]').fill("2026-12-19")
        self.expect(count).to_have_text("Invalid date range")
        self.expect(rows).to_have_count(0)
        self.expect(pager).to_have_count(0)
        filters.get_by_role("button", name="Clear filters").click()
        filters.locator('[name="q"]').fill(prefix.lower())
        self.expect(count).to_contain_text("Showing 1–10 of 13 matching orders")
        filters.locator('[name="fulfillment"]').select_option("Delivery")
        self.expect(count).to_contain_text("Showing 1–4 of 4 matching orders")
        filters.locator('[name="payment"]').select_option("Paid")
        self.expect(count).to_contain_text("Showing 1–2 of 2 matching orders")
        self.assertEqual(visible_ids(), [ids[7], ids[1]])
        self.expect(shortcuts.locator('[data-ou-status=""]').locator("strong")).to_have_text(f"{len(actual):,}")
        filters.get_by_role("button", name="Clear filters").click()
        filters.locator('[name="q"]').fill(prefix)

        # Confirm genuine filters before inducing a failure on page 2. A
        # malformed scoped page cannot leave previous orders actionable; exact
        # page Retry must preserve the failed request instead of jumping to page 1.
        self.expect(count).to_contain_text("Showing 1–10 of 13 matching orders")
        pattern = re.compile(r"/api/v1/orders/history(?:\?.*)?$")
        failed_queries = []

        def bad_page(route):
            query = parse_qs(urlsplit(route.request.url).query)
            if query.get("page") != ["2"]:
                route.continue_()
                return
            failed_queries.append(query)
            response = route.fetch()
            real = response.json()
            self.assertEqual(real["page"], 2)
            self.assertEqual(real["count"], 13)
            real["items"][0]["farmer_id"] = foreign_user
            route.fulfill(response=response, json=real)

        page.route(pattern, bad_page)
        try:
            pager.get_by_role("button", name="Next").click()
            retry = page.locator("#ou-results [data-ou-history-retry]")
            self.expect(retry).to_be_visible()
            self.expect(rows).to_have_count(0)
            self.expect(pager).to_have_count(0)
            self.assertEqual(len(failed_queries), 1)
        finally:
            page.unroute(pattern, bad_page)
        with page.expect_response(lambda response: urlsplit(response.url).path == history_path) as pending:
            retry.click()
        self.assertEqual(parse_qs(urlsplit(pending.value.url).query), failed_queries[0])
        self.assertEqual(pending.value.status, 200)
        self.expect(count).to_contain_text("Showing 11–13 of 13 matching orders")
        self.expect(rows).to_have_count(3)

        # A corrupt aggregate on full refresh must fail closed as well. A
        # global Retry follows the selected filters and retained history page.
        def bad_totals(route):
            response = route.fetch()
            real = response.json()
            real["counts"]["All"] += 1
            route.fulfill(response=response, json=real)

        page.route(pattern, bad_totals)
        try:
            page.get_by_role("button", name="Refresh", exact=True).click()
            self.expect(page.locator(".workspace-error")).to_contain_text("Order data unavailable")
            self.expect(rows).to_have_count(0)
            self.expect(pager).to_have_count(0)
        finally:
            page.unroute(pattern, bad_totals)
        page.get_by_role("button", name="Retry", exact=True).click()
        self.ready(page, "Order history")
        self.expect(count).to_contain_text("Showing 11–13 of 13 matching orders")
        self.expect(filters.locator('[name="q"]')).to_have_value(prefix)
        self.assertTrue(reads)
        self.assertTrue(all(path == history_path for path, _ in reads), reads)
        self.assertEqual(writes, [])
        self.no_page_overflow(page)

    def test_farmer_mobile_browse_to_order_details(self):
        page = self.start_role("farmer", 360)
        self.expect(page.locator(".farmer-bottom-nav")).to_be_visible()
        page.locator("#farmerSearch").fill("Hybrid corn")
        self.expect(page.locator("#farmerCount")).to_have_text("1 products found")
        page.get_by_role("button", name="Details for Hybrid corn seeds").click()
        self.ready(page, "Hybrid corn seeds")
        page.locator("#farmerQty").fill("2")
        page.get_by_role("button", name="Add to cart", exact=True).click()
        self.expect(page.locator("#main")).to_contain_text("2 already in your cart.")
        self.go(page, "Cart", 360)
        page.get_by_role("button", name="Proceed to checkout").click()
        self.ready(page, "Checkout")
        page.locator('[name="fulfillment"][value="Delivery"]').check()
        self.expect(page.locator('[name="address"]')).to_be_visible()
        self.expect(page.locator('[name="address"]')).to_have_attribute("required", "")
        page.locator('[name="fulfillment"][value="Pickup"]').check()
        self.expect(page.locator('[name="address"]')).to_be_hidden()
        page.get_by_label("Contact details").fill("Synthetic browser QA")
        page.get_by_role("button", name="Submit order", exact=True).click()
        self.ready(page, "Order submitted")
        ref = page.locator(".farmer-confirm-ref strong").inner_text()
        page.get_by_role("button", name="View order", exact=True).click()
        self.ready(page, ref)
        page.reload()
        self.ready(page, ref)
        page.get_by_role("button", name="Cancel order", exact=True).click()
        self.ready(page, "Cancel order")
        page.get_by_label("Reason for cancellation").fill("Synthetic cancellation")
        page.locator('#ou-operation-form button[type="submit"]').click()
        self.ready(page, ref)
        self.expect(page.locator(".ou-detail-top .pill")).to_have_text("Cancelled")
        for name in ("Orders", "Notifications", "Account", "Browse"):
            self.go(page, name, 360)
        page.set_viewport_size({"width": 1440, "height": 900})
        self.expect(page.locator(".farmer-desktop-nav")).to_be_visible()
        self.no_page_overflow(page)

    def test_farmer_checkout_acknowledgement_and_reload_recovery(self):
        """A real isolated reservation survives ambiguous acknowledgements without duplication."""
        import json

        page = self.start_role("farmer", 390)
        headers = {"Authorization": "Bearer " + page.evaluate("sessionStorage.getItem('agri_token')")}
        me = page.request.get(self.url + "/api/v1/me", headers=headers)
        self.assertEqual(me.status, 200)
        farmer_id = me.json()["id"]
        prefix = "QA-CHECKOUT-" + secrets.token_hex(5)
        product_name = prefix + " pack"
        contact = prefix + " private contact"
        address = prefix + " private address"
        attempts, acknowledgements, tampered_reads = [], [], []
        proof_reads, all_order_reads = [], []
        fresh_after_replay = [False]
        with sqlite3.connect(self.fixture_db) as db:
            listing_id = db.execute(
                "INSERT INTO listings(store_id,sku,name,category,unit,price,on_hand,reserved,threshold,active) "
                "VALUES(?,?,?,?,?,?,?,?,?,1)",
                (1, prefix, product_name, "Tools", "pack", 10001, 8, 0, 1),
            ).lastrowid

        def cleanup():
            # These are exclusively this test's synthetic rows in its
            # disposable loopback database, including possible duplicate writes.
            with sqlite3.connect(self.fixture_db) as db:
                db.execute("PRAGMA foreign_keys=ON")
                ids = [row[0] for row in db.execute(
                    "SELECT DISTINCT order_id FROM order_lines WHERE listing_id=?", (listing_id,))]
                for oid in ids:
                    db.execute("DELETE FROM audit WHERE entity='Order' AND ref=?", (oid,))
                    db.execute("DELETE FROM notifications WHERE user_id=? AND message=?",
                               (farmer_id, f"Order ORD-{oid:04d} submitted."))
                    db.execute("DELETE FROM order_lines WHERE order_id=?", (oid,))
                    db.execute("DELETE FROM orders WHERE id=?", (oid,))
                for key, _ in attempts:
                    db.execute("DELETE FROM idempotency WHERE user_id=? AND operation='submit_order' AND key=?",
                               (farmer_id, key))
                db.execute("DELETE FROM listings WHERE id=?", (listing_id,))
        self.addCleanup(cleanup)

        # The route mutates only the RESPONSE seen by Chromium; the first,
        # second and final requests run through the actual API and database.
        def orders(route):
            request = route.request
            if request.method == "POST":
                attempts.append((request.headers.get("idempotency-key"), request.post_data))
                attempt = len(attempts)
                if attempt == 3:
                    route.fulfill(status=409, json={"detail": "Price changed; review cart"})
                    return
                response = route.fetch()
                self.assertEqual(response.status, 200)
                ack = response.json()
                acknowledgements.append(ack)
                if attempt == 1:
                    # The reservation committed, but its acknowledgement
                    # was lost in transit. A new key would duplicate it.
                    route.fulfill(status=408, json={"detail": "Synthetic lost checkout acknowledgement"})
                else:
                    fresh_after_replay[0] = True
                    route.fulfill(response=response)
            elif fresh_after_replay[0]:
                fresh_after_replay[0] = False
                self.assertEqual(request.method, "GET")
                oid = acknowledgements[0]["id"]
                self.assertEqual(urlsplit(request.url).path, f"/api/v1/orders/{oid}")
                response = route.fetch()
                self.assertEqual(response.status, 200)
                row = response.json()
                self.assertEqual(row, acknowledgements[0])
                proof_reads.append(oid)
                if len(attempts) == 2:
                    # A missing selected read cannot corroborate a valid POST
                    # even though the actual scoped HTTP lookup succeeded.
                    tampered_reads.append(oid)
                    route.fulfill(status=404, json={"detail": "Record not found"})
                else:
                    route.fulfill(response=response)
            else:
                route.continue_()

        storage_key = f"agri_pending_checkout:{farmer_id}"

        def metadata():
            raw = page.evaluate("(key) => sessionStorage.getItem(key)", storage_key)
            self.assertIsNotNone(raw)
            self.assertNotIn(contact, raw)
            self.assertNotIn(address, raw)
            data = json.loads(raw)
            self.assertNotIn("contact", data)
            self.assertNotIn("address", data)
            self.assertNotIn("payload", data)
            return data

        def assert_one_reservation():
            with sqlite3.connect(self.fixture_db) as db:
                self.assertEqual(db.execute(
                    "SELECT on_hand,reserved FROM listings WHERE id=?", (listing_id,)
                ).fetchone(), (8, 2))
                self.assertEqual(db.execute(
                    "SELECT order_id,qty,price FROM order_lines WHERE listing_id=?", (listing_id,)
                ).fetchall(), [(acknowledgements[0]["id"], 2, 10001)])
                self.assertEqual(db.execute(
                    "SELECT COUNT(*) FROM idempotency WHERE user_id=? AND operation='submit_order' AND key=?",
                    (farmer_id, attempts[0][0])
                ).fetchone()[0], 1)

        def assert_pending(count):
            self.ready(page, "Recover your order")
            self.expect(page.get_by_role("button", name="Retry order submission", exact=True)).to_be_enabled()
            self.expect(page.locator(".farmer-summary")).to_contain_text("₱200.02")
            self.expect(page.locator("#toast")).not_to_contain_text("submitted successfully")
            self.expect(page.locator(".farmer-confirmation")).to_have_count(0)
            self.assertEqual(len(attempts), count)
            current = metadata()
            self.assertEqual(current["key"], attempts[0][0])
            self.assertEqual(current["items"][0]["id"], listing_id)
            self.assertEqual(current["items"][0]["qty"], 2)
            assert_one_reservation()

        # Catch both legacy list requests and the selected read for each
        # acknowledged attempt; no list fallback is permitted on proof failure.
        pattern = re.compile(r"/api/v1/orders(?:/[0-9]+)?$")
        def track_order_read(request):
            url = urlsplit(request.url)
            if request.method == "GET" and url.path.startswith("/api/v1/orders"):
                all_order_reads.append((url.path, url.query))
        page.on("request", track_order_read)
        page.route(pattern, orders)
        try:
            self.go(page, "Browse", 390)
            page.locator("#farmerSearch").fill(prefix)
            self.expect(page.locator("#farmerCount")).to_have_text("1 products found")
            page.get_by_role("button", name=f"Details for {product_name}", exact=True).click()
            self.ready(page, product_name)
            page.locator("#farmerQty").fill("2")
            page.get_by_role("button", name="Add to cart", exact=True).click()
            self.go(page, "Cart", 390)
            page.get_by_role("button", name="Proceed to checkout", exact=True).click()
            self.ready(page, "Checkout")
            page.locator('[name="fulfillment"][value="Delivery"]').check()
            page.locator('[name="payment_method"][value="Bank transfer"]').check()
            page.get_by_label("Contact details").fill(contact)
            page.get_by_label("Delivery address").fill(address)
            page.get_by_role("button", name="Submit order", exact=True).click()
            assert_pending(1)
            saved = metadata()
            self.assertTrue(attempts[0][0])
            self.assertEqual(json.loads(attempts[0][1]), {
                "store_id": 1, "lines": [{"listing_id": listing_id, "quantity": 2,
                                         "expected_unit_price": 10001}],
                "fulfillment": "Delivery", "payment_method": "Bank transfer",
                "contact": contact, "address": address,
            })
            # The cart stays locked while the result is unknown.
            page.get_by_role("button", name="Back to cart", exact=True).click()
            self.ready(page, "Your cart")
            self.expect(page.get_by_role("button", name=f"Remove {product_name}", exact=True)).to_be_disabled()
            page.locator(".farmer-summary").get_by_role("button", name="Recover order", exact=True).click()
            self.ready(page, "Recover your order")
            self.expect(page.get_by_label("Contact details")).to_have_value(contact)
            self.expect(page.get_by_label("Delivery address")).to_have_value(address)

            # Second attempt is acknowledged, but its selected read returns 404.
            page.get_by_role("button", name="Retry order submission", exact=True).click()
            assert_pending(2)
            self.assertEqual(tampered_reads, [acknowledgements[0]["id"]])
            proof_path = f"/api/v1/orders/{acknowledgements[0]['id']}"
            self.assertEqual(all_order_reads, [(proof_path, "")])
            self.assertEqual(metadata(), saved)
            self.assertEqual(attempts[1], attempts[0])
            # Even a normally definitive price rejection cannot release an
            # unresolved replay for which a previous reservation may exist.
            page.get_by_role("button", name="Retry order submission", exact=True).click()
            assert_pending(3)
            self.assertEqual(attempts[2], attempts[0])
            self.assertEqual(metadata(), saved)

            # Recovery metadata survives reload, but contact/address do not.
            page.reload()
            self.ready(page, "Recover your order")
            self.expect(page.get_by_label("Contact details")).to_have_value("")
            self.expect(page.get_by_label("Delivery address")).to_have_value("")
            self.expect(page.locator('[name="fulfillment"][value="Delivery"]')).to_be_checked()
            self.expect(page.locator('[name="payment_method"][value="Bank transfer"]')).to_be_checked()
            self.assertEqual(metadata(), saved)
            page.get_by_label("Contact details").fill(contact)
            page.get_by_label("Delivery address").fill(address)
            page.get_by_role("button", name="Retry order submission", exact=True).click()
            self.ready(page, "Order submitted")
            ref = f"ORD-{acknowledgements[0]['id']:04d}"
            self.expect(page.locator(".farmer-confirm-ref strong")).to_have_text(ref)
            self.assertEqual(len(attempts), 4)
            self.assertTrue(all(attempt == attempts[0] for attempt in attempts))
            self.assertEqual(len(acknowledgements), 3)
            self.assertTrue(all(ack == acknowledgements[0] for ack in acknowledgements))
            self.assertEqual(proof_reads, [acknowledgements[0]["id"]] * 2)
            self.assertEqual(all_order_reads, [(proof_path, "")] * 2)
            self.assertIsNone(page.evaluate("(key) => sessionStorage.getItem(key)", storage_key))
            assert_one_reservation()
            page.get_by_role("button", name="View order", exact=True).click()
            self.ready(page, ref)
            self.go(page, "Cart", 390)
            self.expect(page.get_by_role("heading", name="Your cart is empty", exact=True)).to_be_visible()
        finally:
            page.unroute(pattern, orders)
            page.remove_listener("request", track_order_read)

    def test_farmer_catalog_cart_conflict_focus_and_snapshot_recovery(self):
        # Read-only journey using isolated rows in the disposable local DB; no
        # order is submitted. The large fixture reproduces a fractional-cent
        # presentation error that binary floating-point currency formatting
        # would otherwise cause for a valid, representable centavo total.
        prefix = f"QA-FARMER-{secrets.token_hex(4)}"
        ids = {}
        with sqlite3.connect(self.fixture_db) as db:
            for label, store_id, category, price, stock in (
                ("Packed", 1, "Seeds", 10001, 2),
                ("Unavailable", 1, "Seeds", 15000, 0),
                ("Other store", 2, "Seeds", 20000, 3),
                ("Other category", 1, "Tools", 25000, 3),
                ("Exact price", 1, "Tools", 2147483647, 4000003),
            ):
                ids[label] = db.execute(
                    "INSERT INTO listings(store_id,sku,name,category,unit,price,on_hand,"
                    "reserved,threshold,active) VALUES(?,?,?,?,?,?,?,?,?,?)",
                    (store_id, f"{prefix}-{label}", f"{prefix} {label}", category,
                     "pack", price, stock, 0, 0, 1),
                ).lastrowid

        def remove_fixtures():
            with sqlite3.connect(self.fixture_db) as db:
                db.execute("DELETE FROM listings WHERE sku LIKE ?", (prefix + "-%",))
        self.addCleanup(remove_fixtures)

        page = self.start_role("farmer", 390)
        order_posts = []
        page.on("request", lambda req: order_posts.append(req.url)
                if req.method == "POST" and urlsplit(req.url).path == "/api/v1/orders"
                else None)

        def card(label):
            return page.locator(".farmer-product").filter(
                has=page.get_by_role("heading", name=f"{prefix} {label}", exact=True))

        def add_button(label):
            return card(label).get_by_role("button", name=f"Add {prefix} {label} to cart",
                                           exact=True)

        def assert_cart_subtotal(amount):
            self.expect(page.locator(".farmer-summary").locator(".lineitem")
                        .filter(has_text="Product subtotal")).to_contain_text(amount)

        # Intersect search, category, store and the new out-of-stock filter.
        page.locator("#farmerSearch").fill(prefix)
        page.locator('[name="farmerCategory"]').select_option("Seeds")
        page.locator('[name="farmerStore"]').select_option("1")
        page.locator('[name="farmerStock"]').select_option("out")
        self.expect(card("Unavailable")).to_be_visible()
        self.expect(add_button("Unavailable")).to_be_disabled()
        self.expect(page.locator(".farmer-product")).to_have_count(1)
        page.locator('[name="farmerStock"]').select_option("in")
        self.expect(page.locator(".farmer-product")).to_have_count(1)
        self.expect(card("Packed")).to_be_visible()

        # Keyboard adds retain focus, and an exhausted card offers a usable
        # fallback rather than losing focus or advertising another unit.
        add_button("Packed").focus()
        add_button("Packed").press("Enter")
        self.expect(card("Packed")).to_contain_text("1 in cart")
        self.expect(add_button("Packed")).to_be_focused()
        add_button("Packed").press("Enter")
        self.expect(card("Packed")).to_contain_text("2 in cart")
        self.expect(add_button("Packed")).to_be_disabled()
        self.expect(card("Packed").get_by_role("button",
                    name=f"Details for {prefix} Packed", exact=True)).to_be_focused()

        # A malformed (duplicate listing ID) snapshot must not masquerade as
        # an empty catalog, expose stale Add controls, or discard the cart.
        pattern = "**/api/v1/listings"

        def duplicate_listing(route):
            rows = route.fetch().json()
            packed = next(row for row in rows if row["id"] == ids["Packed"])
            route.fulfill(json=[*rows, {**packed, "name": prefix + " malformed"}])

        page.route(pattern, duplicate_listing)
        try:
            page.locator('.farmer-bottom-nav [data-act="nav:Browse"]').click()
            self.expect(page.locator("#main .workspace-error")).to_contain_text(
                "Product data could not be verified.")
            self.expect(page.locator("#main .farmer-product")).to_have_count(0)
            self.expect(page.locator('#main [data-act^="add:"]')).to_have_count(0)
            self.expect(page.locator("#main")).not_to_contain_text(prefix + " malformed")
            self.expect(page.locator("#main")).not_to_contain_text("No products available")
        finally:
            page.unroute(pattern, duplicate_listing)
        page.get_by_role("button", name="Retry", exact=True).click()
        self.ready(page)
        self.expect(card("Packed")).to_contain_text("2 in cart")
        self.expect(add_button("Packed")).to_be_disabled()

        # Empty successful snapshots have a different message; normal
        # browsing afterward must still retain the existing cart.
        def empty_catalog(route):
            route.fulfill(json=[])

        page.route(pattern, empty_catalog)
        try:
            page.locator('.farmer-bottom-nav [data-act="nav:Browse"]').click()
            self.expect(page.locator("#main")).to_contain_text("No products available")
            self.expect(page.locator("#main .workspace-error")).to_have_count(0)
            self.expect(page.locator('#main [data-act^="add:"]')).to_have_count(0)
        finally:
            page.unroute(pattern, empty_catalog)
        self.go(page, "Cart", 390)
        assert_cart_subtotal("200.02")
        checkout = page.get_by_role("button", name="Proceed to checkout", exact=True)
        self.expect(checkout).to_be_enabled()
        decrement = page.get_by_role("button", name=f"Decrease {prefix} Packed quantity", exact=True)
        increment = page.get_by_role("button", name=f"Increase {prefix} Packed quantity", exact=True)
        decrement.focus()
        decrement.press("Enter")
        assert_cart_subtotal("100.01")
        self.expect(decrement).to_be_focused()
        increment.press("Enter")
        assert_cart_subtotal("200.02")
        self.expect(increment).to_be_disabled()

        # A price/stock change is shown on the *existing* line; an explicit
        # price acceptance does not silently resolve insufficient stock.
        def changed_listing(route):
            rows = route.fetch().json()
            route.fulfill(json=[{**row, "price": 10151, "available": 1}
                                if row["id"] == ids["Packed"] else row for row in rows])

        page.route(pattern, changed_listing)
        try:
            self.go(page, "Cart", 390)
            row = page.locator(".farmer-cart-row")
            self.expect(row).to_have_count(1)
            self.expect(row).to_contain_text("Only 1 currently available")
            self.expect(row).to_contain_text("Current price:")
            self.expect(row).to_contain_text("101.51")
            assert_cart_subtotal("200.02")
            self.expect(checkout).to_be_disabled()
            row.get_by_role("button", name="Accept updated price", exact=True).click()
            assert_cart_subtotal("203.02")
            self.expect(checkout).to_be_disabled()
            decrement.press("Enter")
            assert_cart_subtotal("101.51")
            self.expect(checkout).to_be_enabled()
        finally:
            page.unroute(pattern, changed_listing)

        # A valid high order amount retains the exact centavo across detail,
        # cart and checkout review without actually posting the order.
        page.get_by_role("button", name=f"Remove {prefix} Packed", exact=True).click()
        self.expect(page.locator("#main")).to_contain_text("Your cart is empty")
        page.set_viewport_size({"width": 1440, "height": 900})
        self.go(page, "Browse", 1440)
        page.locator('[name="farmerCategory"]').select_option("")
        page.locator('[name="farmerStock"]').select_option("all")
        page.locator("#farmerSearch").fill(prefix + " Exact price")
        card("Exact price").get_by_role("button", name=f"Details for {prefix} Exact price",
                                       exact=True).click()
        self.ready(page, prefix + " Exact price")
        page.locator("#farmerQty").fill("4000003")
        page.get_by_role("button", name="Add to cart", exact=True).click()
        self.expect(page.locator("#main")).to_contain_text("4,000,003 already in your cart.")
        self.go(page, "Cart", 1440)
        assert_cart_subtotal("85,899,410,304,509.41")
        checkout.click()
        self.ready(page, "Checkout")
        assert_cart_subtotal("85,899,410,304,509.41")
        self.no_page_overflow(page)
        self.assertEqual(order_posts, [], "This read/review journey must not submit an order")

    def test_inventory_and_alerts_scoped_status_shortcuts_and_recovery(self):
        # Isolated read-only UI fixtures in the disposable test database. Keep
        # every balance internally consistent and give the low-stock fixture
        # reserved units so threshold comparisons must use availability.
        prefix = f"QA-INV-{secrets.token_hex(4)}"
        ids = {}
        with sqlite3.connect(self.fixture_db) as db:
            for label, store_id, on_hand, reserved, threshold, active in (
                ("Healthy", 1, 8, 1, 3, 1),
                ("Low", 1, 7, 4, 3, 1),
                ("Zero", 1, 5, 5, 3, 1),
                ("Inactive", 1, 0, 0, 3, 0),
                ("Foreign", 2, 1, 0, 3, 1),
            ):
                ids[label] = db.execute(
                    "INSERT INTO listings(store_id,sku,name,category,unit,price,on_hand,"
                    "reserved,threshold,active) VALUES(?,?,?,?,?,?,?,?,?,?)",
                    (store_id, f"{prefix}-{label}", f"{prefix} {label}", "Seeds",
                     "QA pack", 100, on_hand, reserved, threshold, active),
                ).lastrowid

        def remove_fixtures():
            with sqlite3.connect(self.fixture_db) as db:
                db.execute("DELETE FROM listings WHERE sku LIKE ?", (prefix + "-%",))
        self.addCleanup(remove_fixtures)

        with sqlite3.connect(self.fixture_db) as db:
            db.row_factory = sqlite3.Row
            scoped = [dict(row) for row in db.execute(
                "SELECT *,on_hand-reserved AS available FROM listings WHERE store_id=1")]
        low_ids = {r["id"] for r in scoped if r["active"] and 0 < r["available"] <= r["threshold"]}
        zero_ids = {r["id"] for r in scoped if r["active"] and r["available"] == 0}
        inactive_ids = {r["id"] for r in scoped if not r["active"]}

        def detail_ids(p, kind):
            return set(p.locator(f'[data-mg-table="{kind}"] [data-act^="mg-stock:"]').evaluate_all(
                "(buttons) => buttons.map(b => Number(b.dataset.act.split(':')[1]))"
            ))

        def shortcut(p, name):
            return p.locator(f'#main [data-act="mg-stock-filter:{name}"]')

        manager = self.start_role("manager", 1024)
        self.go(manager, "Inventory", 1024)
        self.ready(manager, "Inventory")
        self.expect(manager.get_by_role("heading", name="Current stock", exact=True)).to_be_visible()
        self.assertEqual(detail_ids(manager, "inventory"), {r["id"] for r in scoped})
        for name, count in (("all", len(scoped)), ("Low stock", len(low_ids)),
                            ("Out of stock", len(zero_ids)), ("Inactive", len(inactive_ids))):
            self.expect(shortcut(manager, name).locator("strong")).to_have_text(f"{count:,}")
        self.expect(manager.locator(f'#main [data-act="adjust:{ids["Low"]}"]')).to_have_count(1)
        inventory_filters = manager.locator('[data-mg-filter="inventory"]')
        inventory_status = inventory_filters.locator('select[name="status"]')
        shortcut(manager, "Low stock").click()
        self.expect(inventory_status).to_have_value("Low stock")
        self.expect(shortcut(manager, "Low stock")).to_have_attribute("aria-pressed", "true")
        self.assertEqual(detail_ids(manager, "inventory"), low_ids)
        inventory_status.select_option(value="Out of stock")
        self.expect(shortcut(manager, "Out of stock")).to_have_attribute("aria-pressed", "true")
        self.expect(shortcut(manager, "Low stock")).to_have_attribute("aria-pressed", "false")
        self.assertEqual(detail_ids(manager, "inventory"), zero_ids)
        inventory_filters.get_by_role("button", name="Clear filters", exact=True).click()
        self.expect(inventory_status).to_have_value("")
        self.expect(shortcut(manager, "all")).to_have_attribute("aria-pressed", "true")
        self.assertEqual(detail_ids(manager, "inventory"), {r["id"] for r in scoped})

        search = inventory_filters.get_by_role("searchbox")
        search.fill(prefix)
        shortcut(manager, "Low stock").click()
        self.expect(search).to_have_value(prefix)
        self.assertEqual(detail_ids(manager, "inventory"), {ids["Low"]})
        row = manager.locator('[data-mg-table="inventory"] tbody tr')
        self.expect(row).to_contain_text("QA pack")
        self.expect(row.get_by_role("cell").nth(3)).to_have_text("7")
        self.expect(row.get_by_role("cell").nth(4)).to_have_text("4")
        self.expect(row.get_by_role("cell").nth(5)).to_have_text("3")
        search.fill(prefix + "-does-not-exist")
        self.expect(manager.locator('[data-mg-table="inventory"]')).to_contain_text("No matching listings.")
        self.assertEqual(detail_ids(manager, "inventory"), set())
        self.expect(shortcut(manager, "Low stock").locator("strong")).to_have_text(f"{len(low_ids):,}")
        inventory_filters.get_by_role("button", name="Clear filters", exact=True).click()

        self.go(manager, "Stock alerts", 1024)
        self.expect(manager.get_by_role("heading", name="Listings requiring replenishment", exact=True)).to_be_visible()
        self.assertEqual(detail_ids(manager, "alerts"), low_ids | zero_ids)
        self.expect(shortcut(manager, "all").locator("strong")).to_have_text(f"{len(low_ids | zero_ids):,}")
        alert_filters = manager.locator('[data-mg-filter="alerts"]')
        shortcut(manager, "Out of stock").click()
        self.expect(alert_filters.locator('select[name="status"]')).to_have_value("Out of stock")
        self.assertEqual(detail_ids(manager, "alerts"), zero_ids)
        alert_filters.get_by_role("searchbox").fill(prefix + "-does-not-exist")
        self.expect(manager.locator('[data-mg-table="alerts"]')).to_contain_text("No matching alerts.")
        alert_filters.get_by_role("button", name="Clear filters", exact=True).click()
        self.assertEqual(detail_ids(manager, "alerts"), low_ids | zero_ids)

        staff = self.start_role("staff", 390)
        self.go(staff, "Inventory", 390)
        self.assertEqual(detail_ids(staff, "inventory"), {r["id"] for r in scoped})
        self.expect(staff.locator('#main [data-act^="adjust:"]')).to_have_count(0)
        for width in (390, 768, 1024, 1440):
            staff.set_viewport_size({"width": width, "height": 900})
            self.no_page_overflow(staff)
        self.go(staff, "Stock alerts", 1440)
        self.assertEqual(detail_ids(staff, "alerts"), low_ids | zero_ids)
        self.expect(staff.locator('#main [data-act^="adjust:"]')).to_have_count(0)
        staff.set_viewport_size({"width": 390, "height": 900})
        self.no_page_overflow(staff)

        # Only synthetic loopback response interception: if one foreign row is
        # returned, fail closed rather than exposing it or showing false zero.
        pattern = "**/api/v1/inventory"
        def invalid_scope(route):
            rows = route.fetch().json()
            route.fulfill(json=[*rows, {**rows[0], "id": ids["Foreign"],
                                       "store_id": 2, "name": prefix + " foreign response"}])
        staff.route(pattern, invalid_scope)
        try:
            staff.reload()
            error = staff.locator("#main .workspace-error")
            self.expect(error).to_contain_text("Inventory data unavailable")
            self.expect(staff.locator('#main [data-act^="mg-stock:"]')).to_have_count(0)
            self.expect(staff.locator('#main [data-act^="mg-stock-filter:"]')).to_have_count(0)
            self.expect(staff.locator("#main")).not_to_contain_text(prefix + " foreign response")
            self.expect(staff.locator("#main")).not_to_contain_text("No stock alerts.")
            self.no_page_overflow(staff)
        finally:
            staff.unroute(pattern, invalid_scope)
        staff.get_by_role("button", name="Retry", exact=True).click()
        self.ready(staff, "Stock alerts")
        self.assertEqual(detail_ids(staff, "alerts"), low_ids | zero_ids)

        # Distinguish an actual empty response from filtered-empty or invalid.
        def empty_stock(route):
            route.fulfill(json=[])
        staff.route(pattern, empty_stock)
        try:
            staff.reload()
            self.ready(staff, "Stock alerts")
            self.expect(staff.locator('[data-mg-table="alerts"]')).to_contain_text("No stock alerts.")
            self.go(staff, "Inventory", 390)
            self.expect(staff.locator('[data-mg-table="inventory"]')).to_contain_text("No inventory listings yet.")
        finally:
            staff.unroute(pattern, empty_stock)

    def test_product_catalog_filters_scope_and_deactivation_confirmation(self):
        # Read and update only isolated SQLite fixtures in the disposable
        # browser server. Distinct prices one centavo apart catch rounding,
        # while reserved quantities distinguish available from on-hand stock.
        prefix = "QA-CAT-" + secrets.token_hex(4)
        seed_category = prefix + " Seeds"
        tool_category = prefix + " Tools"
        fixtures = (
            # label, store, category, unit, cents, on_hand, reserved, threshold, active
            ("Healthy", 1, seed_category, "QA pack", 12344, 9, 1, 3, 1),
            ("Low", 1, seed_category, "QA pack", 12345, 7, 4, 3, 1),
            ("Zero", 1, tool_category, "QA unit", 12346, 5, 5, 3, 1),
            ("Inactive", 1, tool_category, "QA unit", 12345, 8, 0, 3, 0),
            ("Free", 1, tool_category, "QA unit", 0, 5, 0, 3, 1),
            ("Foreign", 2, prefix + " Foreign", "QA pack", 12345, 9, 0, 3, 1),
        )
        ids = {}
        with sqlite3.connect(self.fixture_db) as db:
            for label, store, category, unit, price, on_hand, reserved, threshold, active in fixtures:
                ids[label] = db.execute(
                    "INSERT INTO listings(store_id,sku,name,category,unit,price,on_hand,"
                    "reserved,threshold,active) VALUES(?,?,?,?,?,?,?,?,?,?)",
                    (store, f"{prefix}-{label}", f"{prefix} {label}", category, unit,
                     price, on_hand, reserved, threshold, active),
                ).lastrowid

        def remove_fixtures():
            with sqlite3.connect(self.fixture_db) as db:
                db.execute("PRAGMA foreign_keys=ON")
                db.execute("DELETE FROM audit WHERE entity='Listing' AND ref=?", (ids["Low"],))
                db.execute("DELETE FROM listings WHERE sku LIKE ?", (prefix + "-%",))
        self.addCleanup(remove_fixtures)

        with sqlite3.connect(self.fixture_db) as db:
            db.row_factory = sqlite3.Row
            scoped = [dict(r) for r in db.execute(
                "SELECT *,on_hand-reserved AS available FROM listings WHERE store_id=1")]
            foreign = dict(db.execute(
                "SELECT *,on_hand-reserved AS available FROM listings WHERE id=?",
                (ids["Foreign"],)).fetchone())
        scoped_ids = {r["id"] for r in scoped}
        active_ids = {r["id"] for r in scoped if r["active"] == 1}
        categories = {r["category"] for r in scoped}

        manager = self.start_role("manager", 1024)
        self.go(manager, "Catalog", 1024)
        self.ready(manager, "Product catalog")
        directory = manager.locator('[data-mg-table="catalog"]')
        filters = manager.locator('[data-mg-filter="catalog"]')
        results = manager.locator('[data-mg-count="catalog"]')

        def metric(label):
            return manager.locator(".mg-catalog-overview .mg-stat").filter(
                has=manager.get_by_text(re.compile("^" + re.escape(label) + "$", re.I), exact=True)
            ).locator("strong")

        def row_ids():
            return directory.locator('[data-act^="mg-listing:"]').evaluate_all(
                "(buttons) => buttons.map(b => Number(b.dataset.act.split(':')[1]))")

        def row(label):
            return directory.locator("tbody tr").filter(
                has=manager.locator(f'[data-act="mg-listing:{ids[label]}"]'))
    
        def clear():
            filters.get_by_role("button", name="Clear filters", exact=True).click()
            for name in ("q", "category", "unit", "status", "sort", "min_price", "max_price", "active"):
                self.expect(filters.locator(f'[name="{name}"]')).to_have_value("")
            self.assertEqual(set(row_ids()), scoped_ids)

        self.expect(manager.locator(".mg-catalog-overview .mg-stat")).to_have_count(4)
        self.expect(metric("Total products")).to_have_text(f"{len(scoped_ids):,}")
        self.expect(metric("Categories")).to_have_text(f"{len(categories):,}")
        self.expect(metric("Suppliers linked")).to_have_text("Unavailable")
        self.expect(metric("Added this month")).to_have_text("Unavailable")
        self.expect(directory.get_by_role("columnheader")).to_have_text([
            "SKU", "Product", "Category", "Unit / pack", "Selling price", "On hand",
            "Reserved", "Available", "Reorder level", "Listing status", "Stock status", "Action",
        ])
        self.assertEqual(set(row_ids()), scoped_ids)
        self.expect(manager.locator("#main")).not_to_contain_text(f"{prefix} Foreign")
        self.expect(row("Low").get_by_role("cell").nth(0)).to_have_text(prefix + "-Low")
        self.expect(row("Low").get_by_role("cell").nth(1)).to_have_text(prefix + " Low")
        self.expect(row("Low").get_by_role("cell").nth(2)).to_have_text(seed_category)
        self.expect(row("Low").get_by_role("cell").nth(3)).to_have_text("QA pack")
        self.expect(row("Low").get_by_role("cell").nth(4)).to_contain_text("123.45")
        for column, value in ((5, "7"), (6, "4"), (7, "3"), (8, "3")):
            self.expect(row("Low").get_by_role("cell").nth(column)).to_have_text(value)
        self.expect(row("Low").get_by_role("cell").nth(9)).to_have_text("Active")
        self.expect(row("Low").get_by_role("cell").nth(10)).to_have_text("Low stock")
        self.expect(row("Zero").get_by_role("cell").nth(10)).to_have_text("Out of stock")
        self.expect(row("Healthy").get_by_role("cell").nth(10)).to_have_text("In stock")
        self.expect(row("Inactive").get_by_role("cell").nth(9)).to_have_text("Inactive")
        self.expect(row("Inactive").get_by_role("cell").nth(10)).to_have_text("Not monitored")

        # All filters are conjunctive, exact-centavo inclusive, and remain
        # server-snapshot read-only. The summary cards remain store-wide.
        query = filters.locator('[name="q"]')
        min_price = filters.locator('[name="min_price"]')
        max_price = filters.locator('[name="max_price"]')
        active = filters.locator('[name="active"]')
        status = filters.locator('[name="status"]')
        category = filters.locator('[name="category"]')
        unit = filters.locator('[name="unit"]')
        sort = filters.locator('[name="sort"]')
        query.fill(prefix)
        self.assertEqual(set(row_ids()), {ids[x] for x in ("Healthy", "Low", "Zero", "Inactive", "Free")})
        min_price.fill("123.45")
        max_price.fill("123.45")
        self.assertEqual(set(row_ids()), {ids["Low"], ids["Inactive"]})
        active.select_option(value="1")
        self.assertEqual(row_ids(), [ids["Low"]])
        category.select_option(value=seed_category)
        unit.select_option(value="QA pack")
        status.select_option(value="Low stock")
        self.assertEqual(row_ids(), [ids["Low"]])
        category.select_option(value=tool_category)
        self.expect(directory).to_contain_text("No matching listings.")
        self.expect(directory).not_to_contain_text("No product listings yet.")
        self.assertEqual(row_ids(), [])
        self.expect(metric("Total products")).to_have_text(f"{len(scoped_ids):,}")
        clear()

        query.fill(prefix)
        max_price.fill("0.00")
        self.assertEqual(row_ids(), [ids["Free"]])
        max_price.fill("")
        min_price.fill("123.44")
        max_price.fill("123.46")
        sort.select_option(value="price-up")
        prices = directory.locator("tbody tr").evaluate_all(
            "(rows) => rows.map(r => r.cells[4].textContent.replace(/[^0-9.]/g, ''))")
        self.assertEqual(prices, ["123.44", "123.45", "123.45", "123.46"])
        sort.select_option(value="price-down")
        prices = directory.locator("tbody tr").evaluate_all(
            "(rows) => rows.map(r => r.cells[4].textContent.replace(/[^0-9.]/g, ''))")
        self.assertEqual(prices, ["123.46", "123.45", "123.45", "123.44"])
        active.select_option(value="0")
        self.assertEqual(row_ids(), [ids["Inactive"]])

        # A malformed range is not a successful empty search. The table
        # withholds actions until a valid range or Clear filters is applied.
        for invalid_min, invalid_max in (("-1", ""), ("1e2", ""), ("123.456", ""),
                                         ("9999999999999999999999", ""), ("123.46", "123.45")):
            min_price.fill(invalid_min)
            max_price.fill(invalid_max)
            self.expect(manager.locator("#main")).to_contain_text(
                "Enter valid PHP prices with at most two decimal places, and a minimum no greater than the maximum.")
            self.expect(results).to_have_text("Invalid price range")
            self.assertEqual(row_ids(), [])
            self.expect(directory.locator('[data-act^="edit:"]')).to_have_count(0)
            self.expect(directory).not_to_contain_text("No matching listings.")
        clear()
        for width in (390, 768, 1024, 1440):
            manager.set_viewport_size({"width": width, "height": 900})
            self.no_page_overflow(manager)

        # Only synthetic loopback interception; the foreign record is an
        # actual adjacent-store SQLite row. Reject the entire snapshot and
        # retry against the real scoped endpoint, for catalog and detail.
        pattern = "**/api/v1/inventory"
        def invalid_scope(route):
            route.fulfill(json=[*route.fetch().json(), foreign])
        manager.set_viewport_size({"width": 390, "height": 900})
        manager.route(pattern, invalid_scope)
        try:
            manager.reload()
            self.expect(manager.locator("#main .workspace-error")).to_contain_text("Inventory data unavailable")
            self.expect(manager.locator("#main")).not_to_contain_text(prefix + " Foreign")
            self.expect(manager.locator("#main")).not_to_contain_text("No product listings yet.")
            self.expect(manager.locator(".mg-catalog-overview")).to_have_count(0)
            self.assertEqual(row_ids(), [])
            self.no_page_overflow(manager)
        finally:
            manager.unroute(pattern, invalid_scope)
        manager.get_by_role("button", name="Retry", exact=True).click()
        self.ready(manager, "Product catalog")
        self.assertEqual(set(row_ids()), scoped_ids)

        def empty_catalog(route):
            route.fulfill(json=[])
        manager.route(pattern, empty_catalog)
        try:
            manager.reload()
            self.ready(manager, "Product catalog")
            self.expect(directory).to_contain_text("No product listings yet.")
            self.expect(directory).not_to_contain_text("No matching listings.")
            self.expect(metric("Total products")).to_have_text("0")
            self.expect(metric("Categories")).to_have_text("0")
            self.expect(metric("Suppliers linked")).to_have_text("Unavailable")
        finally:
            manager.unroute(pattern, empty_catalog)
        manager.reload()
        self.ready(manager, "Product catalog")
        self.assertEqual(set(row_ids()), scoped_ids)

        manager.route(pattern, invalid_scope)
        try:
            manager.locator(f'[data-act="mg-listing:{ids["Low"]}"]').click()
            self.expect(manager.locator("#main .workspace-error")).to_contain_text("Inventory data unavailable")
            self.expect(manager.locator("#main .mg-details")).to_have_count(0)
            self.expect(manager.get_by_role("button", name="Edit listing", exact=True)).to_have_count(0)
        finally:
            manager.unroute(pattern, invalid_scope)
        manager.get_by_role("button", name="Retry", exact=True).click()
        self.ready(manager, prefix + " Low")

        # Ensure a farmer can find the eligible listing before deactivation.
        farmer = self.start_role("farmer", 390)
        farmer.locator("#farmerSearch").fill(prefix + "-Low")
        self.expect(farmer.locator("#farmerCount")).to_have_text("1 products found")

        # The edit form also rejects an invalid snapshot before exposing
        # editable fields, and retries the same selected record safely.
        manager.route(pattern, invalid_scope)
        try:
            manager.get_by_role("button", name="Edit listing", exact=True).click()
            self.expect(manager.locator("#main .workspace-error")).to_contain_text("Inventory data unavailable")
            self.expect(manager.locator("#mg-listing-form")).to_have_count(0)
        finally:
            manager.unroute(pattern, invalid_scope)
        manager.get_by_role("button", name="Retry", exact=True).click()
        self.ready(manager, "Edit listing")
        form = manager.locator("#mg-listing-form")
        registration = form.locator('select[name="active"]')
        confirm = form.locator('input[name="confirm_inactive"]')
        save = form.get_by_role("button", name="Save changes", exact=True)
        self.expect(registration).to_have_value("1")
        self.expect(confirm).to_be_hidden()
        registration.select_option(value="0")
        self.expect(confirm).to_be_visible()
        self.expect(confirm).to_have_attribute("required", "")
        self.expect(form).to_contain_text("deactivating this listing prevents new orders and keeps existing order and stock history.")
        self.expect(confirm).not_to_be_checked()
        confirm.check()
        registration.select_option(value="1")
        self.expect(confirm).to_be_hidden()
        registration.select_option(value="0")
        self.expect(confirm).not_to_be_checked()
        self.no_page_overflow(manager)

        patch_pattern = f"**/api/v1/listings/{ids['Low']}"
        patches = []
        def observe_patch(route):
            if route.request.method == "PATCH":
                patches.append(route.request.post_data_json)
            route.continue_()
        manager.route(patch_pattern, observe_patch)
        try:
            if save.is_enabled():
                save.click()
            self.ready(manager, "Edit listing")
            self.assertEqual(patches, [])
            with sqlite3.connect(self.fixture_db) as db:
                self.assertEqual(db.execute("SELECT active FROM listings WHERE id=?", (ids["Low"],)).fetchone()[0], 1)
            confirm.check()
            save.click()
            self.ready(manager, prefix + " Low")
            self.assertEqual(patches, [{"price": 12345, "threshold": 3, "active": 0, "expected": {"price": 12345, "threshold": 3, "active": 1}}])
        finally:
            manager.unroute(patch_pattern, observe_patch)
        with sqlite3.connect(self.fixture_db) as db:
            self.assertEqual(db.execute(
                "SELECT active,price,on_hand,reserved,threshold FROM listings WHERE id=?",
                (ids["Low"],)).fetchone(), (0, 12345, 7, 4, 3))
        self.expect(manager.locator(".mg-details")).to_contain_text("Inactive")
        farmer.reload()
        self.ready(farmer)
        farmer.locator("#farmerSearch").fill(prefix + "-Low")
        self.expect(farmer.locator("#farmerCount")).to_have_text("0 products found")

        self.go(manager, "Catalog", 390)
        self.expect(row("Low").get_by_role("cell").nth(9)).to_have_text("Inactive")
        self.expect(metric("Total products")).to_have_text(f"{len(scoped_ids):,}")
        self.expect(manager.locator(".mg-catalog-overview")).to_contain_text(f"{len(active_ids)-1:,} active")

        # Catalog navigation and write forms are manager-only; staff retain
        # authorized inventory/detail visibility without mutation controls.
        staff = self.start_role("staff", 390)
        self.expect(staff.locator('#sidebar [data-act="nav:Catalog"]')).to_have_count(0)
        staff.goto(self.url + "/#/catalog")
        staff.reload()
        self.ready(staff)
        self.expect(staff.locator('[data-mg-table="catalog"]')).to_have_count(0)
        self.expect(staff.get_by_role("button", name="Add listing", exact=True)).to_have_count(0)
        staff.goto(self.url + f"/#/listing-form/{ids['Low']}")
        staff.reload()
        self.ready(staff)
        self.expect(staff.locator("#mg-listing-form")).to_have_count(0)
        staff.goto(self.url + f"/#/inventory-detail/{ids['Low']}")
        staff.reload()
        self.ready(staff, prefix + " Low")
        self.expect(staff.locator(".mg-details")).to_contain_text(prefix + "-Low")
        self.expect(staff.get_by_role("button", name="Edit listing", exact=True)).to_have_count(0)
        self.expect(staff.get_by_role("button", name="Adjust stock", exact=True)).to_have_count(0)

    def test_listing_mutations_require_verified_scoped_acknowledgement(self):
        # Real requests hit only the disposable loopback app. Interception
        # changes responses, not the backend transaction, so false success,
        # duplicate submissions and preservation of stock are observable.
        prefix = "QA-S03-" + secrets.token_hex(4)
        sku, other_sku = prefix + "-A", prefix + "-B"
        name, other_name = prefix + " product", prefix + " second product"
        manager = self.start_role("manager", 1024)
        main = manager.locator("#main")
        warning = manager.locator(".mg-write-warning")
        inventory_pattern, create_pattern = "**/api/v1/inventory", "**/api/v1/listings"
        writes, receipts, fresh_reads = [], [], []
        alter_create = [False]

        def clean():
            with sqlite3.connect(self.fixture_db) as db:
                db.execute("PRAGMA foreign_keys=ON")
                for (listing_id,) in db.execute(
                        "SELECT id FROM listings WHERE sku LIKE ?", (prefix + "-%",)).fetchall():
                    db.execute("DELETE FROM movements WHERE listing_id=?", (listing_id,))
                    db.execute("DELETE FROM audit WHERE entity='Listing' AND ref=?", (listing_id,))
                    db.execute("DELETE FROM listings WHERE id=?", (listing_id,))
        self.addCleanup(clean)

        def observe_create(route):
            request = route.request
            self.assertEqual(request.method, "POST")
            writes.append((request.method, request.post_data_json))
            response = route.fetch()
            self.assertEqual(response.status, 200)
            actual = response.json()
            receipts.append(actual)
            if alter_create[0]:
                # The write really succeeded, but this acknowledgement does
                # not match the requested selling price.
                route.fulfill(response=response, json={**actual, "price": actual["price"] + 1})
            else:
                route.fulfill(response=response)

        def observe_inventory(route):
            self.assertEqual(route.request.method, "GET")
            response = route.fetch()
            self.assertEqual(response.status, 200)
            fresh_reads.append((len(receipts), response.json()))
            route.fulfill(response=response)

        def fill_form(product_name, product_sku, price, threshold):
            form = manager.locator("#mg-listing-form")
            form.get_by_label("Product name").fill(product_name)
            form.get_by_label("SKU", exact=True).fill(product_sku)
            form.locator('select[name="category"]').select_option(label="Tools")
            form.get_by_label("Unit / pack").fill("piece")
            form.get_by_label("Selling price (PHP)").fill(price)
            form.get_by_label("Low-stock threshold").fill(threshold)
            return form

        def open_create(product_name, product_sku):
            self.go(manager, "Catalog", 1024)
            manager.get_by_role("button", name="Add listing", exact=True).click()
            self.ready(manager, "New product listing")
            return fill_form(product_name, product_sku, "123.45", "4")

        def deliberate_review(product_name):
            self.ready(manager, "Product catalog")
            self.expect(warning).to_contain_text("Listing change not confirmed")
            self.expect(manager.get_by_role("button", name="Add listing", exact=True)).to_have_count(0)
            manager.get_by_role("button", name="View current listing", exact=True).click()
            self.ready(manager, product_name)
            self.expect(warning).to_contain_text("Listing change not confirmed")
            self.expect(manager.get_by_role("button", name="Edit listing", exact=True)).to_have_count(0)
            manager.get_by_role("button", name="I reviewed the catalog", exact=True).click()
            self.ready(manager, product_name)
            self.expect(warning).to_have_count(0)

        manager.route(create_pattern, observe_create)
        manager.route(inventory_pattern, observe_inventory)
        try:
            form = open_create(name, sku)
            form.get_by_role("button", name="Create listing", exact=True).click()
            self.ready(manager, name)
            self.expect(warning).to_have_count(0)
            self.expect(manager.locator(".mg-details")).to_contain_text("123.45")
            self.assertEqual(len(writes), 1)
            self.assertEqual(writes[0], ("POST", {"name": name, "sku": sku,
                                                 "category": "Tools", "unit": "piece",
                                                 "price": 12345, "threshold": 4}))
            listing_id = receipts[0]["id"]
            self.assertTrue(any(n == 1 and any(r["id"] == listing_id for r in rows)
                                for n, rows in fresh_reads))

            # A successful POST with a contradictory acknowledgement is not
            # a confirmed creation even when the subsequent catalog matches.
            alter_create[0] = True
            form = open_create(other_name, other_sku)
            form.get_by_role("button", name="Create listing", exact=True).click()
            deliberate_review(other_name)
            self.assertEqual(len(writes), 2)
            self.assertEqual(len(receipts), 2)
            self.assertEqual(writes[1][1]["sku"], other_sku)
            self.assertEqual(len([r for r in receipts if r["sku"] == other_sku]), 1)
        finally:
            manager.unroute(create_pattern, observe_create)
            manager.unroute(inventory_pattern, observe_inventory)

        # Add an isolated stock baseline after the genuine creation. The
        # accepted edit/deactivation must not replace balances or history.
        reason = prefix + " opening"
        with sqlite3.connect(self.fixture_db) as db:
            db.execute("UPDATE listings SET on_hand=8,reserved=3 WHERE id=?", (listing_id,))
            db.execute(
                "INSERT INTO movements(listing_id,delta,kind,source,actor,reason,created)"
                " VALUES(?,?,?,?,?,?,?)",
                (listing_id, 8, "Opening", "QA fixture", "System", reason, "2026-06-19T16:05:00+00:00"),
            )
            baseline = db.execute("SELECT * FROM movements WHERE listing_id=?", (listing_id,)).fetchall()

        patch_pattern = f"**/api/v1/listings/{listing_id}"
        patches, patch_receipts = [], []
        stale_next = [False]
        suppress_fresh = [True]
        mismatched_reads = []
        verified_reads = []

        def observe_patch(route):
            request = route.request
            self.assertEqual(request.method, "PATCH")
            patches.append(request.post_data_json)
            response = route.fetch()
            self.assertEqual(response.status, 200)
            patch_receipts.append(response.json())
            stale_next[0] = suppress_fresh[0]
            route.fulfill(response=response)

        def intercept_refresh(route):
            self.assertEqual(route.request.method, "GET")
            response = route.fetch()
            self.assertEqual(response.status, 200)
            rows = response.json()
            if stale_next[0]:
                stale_next[0] = False
                mismatched_reads.append(True)
                # A full and correctly scoped inventory snapshot, but the
                # selected listing contradicts the requested edit.
                rows = [{**r, "price": r["price"] - 1} if r["id"] == listing_id else r for r in rows]
                route.fulfill(response=response, json=rows)
            else:
                if patch_receipts:
                    verified_reads.append((len(patch_receipts), rows))
                route.fulfill(response=response)

        manager.route(patch_pattern, observe_patch)
        manager.route(inventory_pattern, intercept_refresh)
        try:
            self.go(manager, "Catalog", 1024)
            manager.locator(f'[data-act="mg-listing:{listing_id}"]').click()
            self.ready(manager, name)
            manager.get_by_role("button", name="Edit listing", exact=True).click()
            self.ready(manager, "Edit listing")
            form = manager.locator("#mg-listing-form")
            self.expect(form.get_by_label("SKU", exact=True)).to_have_value(sku)
            form.get_by_label("Selling price (PHP)").fill("200.01")
            form.get_by_label("Low-stock threshold").fill("2")
            form.get_by_role("button", name="Save changes", exact=True).click()
            deliberate_review(name)
            self.assertEqual(mismatched_reads, [True])
            self.assertEqual(patches, [{"price": 20001, "threshold": 2, "active": 1, "expected": {"price": 12345, "threshold": 4, "active": 1}}])
            self.expect(manager.locator(".mg-details")).to_contain_text("200.01")

            # The operator explicitly reviews, then initiates a new
            # separately verified edit (not an automatic retry).
            suppress_fresh[0] = False
            manager.get_by_role("button", name="Edit listing", exact=True).click()
            self.ready(manager, "Edit listing")
            form = manager.locator("#mg-listing-form")
            self.expect(form.get_by_label("Selling price (PHP)")).to_have_value("200.01")
            form.get_by_label("Selling price (PHP)").fill("210.02")
            form.get_by_label("Low-stock threshold").fill("5")
            form.locator('select[name="active"]').select_option(value="0")
            form.locator('input[name="confirm_inactive"]').check()
            form.get_by_role("button", name="Save changes", exact=True).click()
            self.ready(manager, name)
            self.expect(warning).to_have_count(0)
            self.expect(manager.locator(".mg-details")).to_contain_text("210.02")
            self.expect(manager.locator(".mg-details")).to_contain_text("Inactive")
            self.assertEqual(patches, [{"price": 20001, "threshold": 2, "active": 1, "expected": {"price": 12345, "threshold": 4, "active": 1}},
                                       {"price": 21002, "threshold": 5, "active": 0, "expected": {"price": 20001, "threshold": 2, "active": 1}}])
            self.assertTrue(any(n == 2 and any(r["id"] == listing_id and r["price"] == 21002
                                              for r in rows) for n, rows in verified_reads))
        finally:
            manager.unroute(patch_pattern, observe_patch)
            manager.unroute(inventory_pattern, intercept_refresh)

        # Check actual database and manager/staff presentation, not forged
        # response data. Each product was created exactly once; PATCH
        # preserved immutable listing identity, stock, and opening ledger.
        with sqlite3.connect(self.fixture_db) as db:
            self.assertEqual(db.execute(
                "SELECT sku,name,unit,category,price,threshold,active,on_hand,reserved"
                " FROM listings WHERE id=?", (listing_id,)).fetchone(),
                (sku, name, "piece", "Tools", 21002, 5, 0, 8, 3))
            self.assertEqual(db.execute("SELECT * FROM movements WHERE listing_id=?",
                                        (listing_id,)).fetchall(), baseline)
            self.assertEqual(db.execute(
                "SELECT COUNT(*) FROM audit WHERE entity='Listing' AND ref=? AND action='Created'",
                (listing_id,)).fetchone()[0], 1)
            self.assertEqual(db.execute(
                "SELECT COUNT(*) FROM audit WHERE entity='Listing' AND ref=? AND action='Updated'",
                (listing_id,)).fetchone()[0], 2)
            self.assertEqual(db.execute(
                "SELECT COUNT(*) FROM listings WHERE sku IN (?,?)", (sku, other_sku)).fetchone()[0], 2)
        self.expect(main.locator(".mg-stat").filter(has_text="Reserved").locator("strong")).to_have_text("3")
        # Simulate a concurrent change in the isolated fixture after the form
        # loaded. The real HTTP PATCH must reject the stale editable snapshot.
        manager.get_by_role("button", name="Edit listing", exact=True).click()
        self.ready(manager, "Edit listing")
        form = manager.locator("#mg-listing-form")
        with sqlite3.connect(self.fixture_db) as db:
            db.execute("UPDATE listings SET price=22000 WHERE id=?", (listing_id,))
        form.get_by_label("Selling price (PHP)").fill("230.00")
        form.get_by_role("button", name="Save changes", exact=True).click()
        self.ready(manager, "Product catalog")
        self.expect(warning).to_contain_text("Listing changed since editing")
        self.expect(warning).to_contain_text("The attempted edit was not applied")
        with sqlite3.connect(self.fixture_db) as db:
            self.assertEqual(db.execute("SELECT price,threshold,active FROM listings WHERE id=?", (listing_id,)).fetchone(), (22000, 5, 0))
            self.assertEqual(db.execute("SELECT COUNT(*) FROM audit WHERE entity='Listing' AND ref=? AND action='Updated'", (listing_id,)).fetchone()[0], 2)
        manager.get_by_role("button", name="I reviewed the catalog", exact=True).click()
        self.expect(warning).to_have_count(0)
        manager.locator(f'[data-act="mg-listing:{listing_id}"]').click()
        self.ready(manager, name)
        manager.get_by_role("button", name="Edit listing", exact=True).click()
        self.ready(manager, "Edit listing")
        # The number input represents PHP 220 exactly; trailing zeroes
        # are formatting, not part of the editable value.
        self.expect(manager.locator("#mg-listing-form").get_by_label("Selling price (PHP)")).to_have_value("220")
        manager.locator("#mg-listing-form").get_by_role("button", name="Save changes", exact=True).click()
        self.ready(manager, name)
        self.expect(warning).to_have_count(0)
        with sqlite3.connect(self.fixture_db) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM audit WHERE entity='Listing' AND ref=? AND action='Updated'", (listing_id,)).fetchone()[0], 2)
        staff = self.start_role("staff", 768)
        self.go(staff, "Inventory", 768)
        staff.locator(f'[data-act="mg-stock:{listing_id}"]').click()
        self.ready(staff, name)
        self.expect(staff.locator("#main .mg-stat").filter(has_text="Available").locator("strong")).to_have_text("5")
        self.expect(staff.locator("#main tbody tr").filter(has_text=reason)).to_have_count(1)
        self.expect(staff.get_by_role("button", name="Edit listing", exact=True)).to_have_count(0)
        self.expect(staff.get_by_role("button", name="Adjust stock", exact=True)).to_have_count(0)

    def test_inventory_detail_validated_ledger_independent_recovery(self):
        # Keep these fixtures entirely within the suite's disposable SQLite
        # store; browser interactions below must only read actual API records.
        prefix = f"QA-S05-{secrets.token_hex(4)}"
        ids = {}
        with sqlite3.connect(self.fixture_db) as db:
            for label, sid, hand, reserved in (
                ("Stock", 1, 15, 3), ("Empty", 1, 0, 0), ("Foreign", 2, 9, 0),
            ):
                ids[label] = db.execute(
                    "INSERT INTO listings(store_id,sku,name,category,unit,price,on_hand,"
                    "reserved,threshold,active) VALUES(?,?,?,?,?,?,?,?,?,?)",
                    (sid, prefix + "-" + label, prefix + " " + label, "Seeds",
                     "QA bag", 12500, hand, reserved, 4, 1),
                ).lastrowid
            db.executemany(
                "INSERT INTO movements(listing_id,delta,kind,source,actor,reason,created)"
                " VALUES(?,?,?,?,?,?,?)",
                [
                    (ids["Stock"], 12, "Opening", prefix + " opening", prefix + " actor",
                     prefix + " initial count", "2026-01-02T15:30:00+00:00"),
                    (ids["Stock"], -2, "Adjustment", "Manual", prefix + " actor",
                     prefix + " recount <verified>", "2026-01-02T16:05:00+00:00"),
                    (ids["Stock"], 5, "Receipt", prefix + " receipt", "Store QA",
                     prefix + " delivery", "2026-01-03T00:45:00Z"),
                    (ids["Foreign"], 9, "Opening", prefix + " foreign source", "Store QA",
                     prefix + " foreign movement", "2026-01-03T02:00:00Z"),
                ],
            )
            initial_stock = db.execute(
                "SELECT id,on_hand,reserved FROM listings ORDER BY id").fetchall()
            initial_movements = db.execute("SELECT * FROM movements ORDER BY id").fetchall()
            initial_audit = db.execute("SELECT * FROM audit ORDER BY id").fetchall()

        def remove_fixtures():
            with sqlite3.connect(self.fixture_db) as db:
                for listing_id in ids.values():
                    db.execute("DELETE FROM movements WHERE listing_id=?", (listing_id,))
                    db.execute("DELETE FROM listings WHERE id=?", (listing_id,))
        self.addCleanup(remove_fixtures)

        stock_id = ids["Stock"]
        stock_path = f"/inventory/{stock_id}/movements"
        ledger_pattern = "**/api/v1" + stock_path
        inventory_pattern = "**/api/v1/inventory"
        stock_route = f"/#/inventory-detail/{stock_id}"

        def get(p, path):
            headers = {"Authorization": "Bearer " + p.evaluate("sessionStorage.getItem('agri_token')")}
            response = p.request.get(self.url + "/api/v1" + path, headers=headers)
            self.assertEqual(response.status, 200)
            return response.json()

        def main(p):
            return p.locator("#main")

        def rows(p):
            return main(p).locator('[data-mg-table="movements"] tbody tr')

        def filters(p):
            return main(p).locator('[data-mg-filter="movements"]')

        def refresh(p):
            main(p).get_by_role("button", name="Refresh inventory", exact=True).click()
            self.ready(p, prefix + " Stock")

        def balance(p, listing):
            self.ready(p, listing["name"])
            for label, value in (("On hand", listing["on_hand"]),
                                 ("Reserved", listing["reserved"]),
                                 ("Available", listing["available"]),
                                 ("Low-stock threshold", listing["threshold"])):
                stat = main(p).locator(".mg-stat").filter(has_text=label)
                self.expect(stat.locator("strong")).to_have_text(f"{value:,}")
                self.expect(stat).to_contain_text(listing["unit"])
            self.expect(main(p).locator(".mg-details")).to_contain_text(listing["sku"])
            self.expect(main(p)).to_contain_text("Receipt lot and expiry history")
            self.expect(main(p)).to_contain_text("Lot balances, remaining expired stock, allocation and expiry enforcement are not available")

        def check_rows(p, records):
            self.expect(rows(p)).to_have_count(len(records))
            for i, entry in enumerate(records):
                cells = rows(p).nth(i).get_by_role("cell")
                self.expect(cells.nth(1)).to_have_text(entry["kind"])
                self.expect(cells.nth(2)).to_contain_text(f'{entry["delta"]:+,}')
                self.expect(cells.nth(2)).to_contain_text("QA bag")
                self.expect(cells.nth(3)).to_have_text(entry["source"])
                self.expect(cells.nth(4)).to_have_text(entry["actor"])
                self.expect(cells.nth(5)).to_have_text(entry["reason"])

        def ledger_failed(p, listing):
            balance(p, listing)
            self.expect(main(p).locator(".mg-ledger-error")).to_contain_text("Movement history unavailable")
            self.expect(rows(p)).to_have_count(0)
            self.expect(main(p)).not_to_contain_text(prefix + " foreign movement")
            self.expect(main(p)).not_to_contain_text("No recorded movements.")
            self.expect(main(p)).not_to_contain_text("No matching movements.")
            self.expect(main(p).get_by_role("button", name="Retry ledger", exact=True)).to_be_visible()

        manager = self.start_role("manager", 390)
        listings = get(manager, "/inventory")
        self.assertFalse(any(x["id"] == ids["Foreign"] for x in listings))
        stock = next(x for x in listings if x["id"] == stock_id)
        empty = next(x for x in listings if x["id"] == ids["Empty"])
        history = get(manager, stock_path)
        self.assertEqual(len(history), 3)
        self.assertEqual([x["kind"] for x in history], ["Receipt", "Adjustment", "Opening"])
        self.assertEqual(get(manager, f"/inventory/{ids['Empty']}/movements"), [])
        manager_requests = []
        manager.on("request", lambda r: manager_requests.append(r) if "/api/v1/" in r.url else None)
        self.go(manager, "Inventory", 390)
        main(manager).locator(f'[data-act="mg-stock:{stock_id}"]').click()
        balance(manager, stock)
        self.expect(main(manager).get_by_role("button", name="Adjust stock", exact=True)).to_be_visible()
        table = main(manager).locator('[data-mg-table="movements"]')
        self.expect(table.get_by_role("columnheader")).to_have_text(
            ["Timestamp (PHT)", "Movement", "Quantity change", "Source", "Actor", "Reason"])
        check_rows(manager, history)
        for width in (360, 390, 768, 1440):
            manager.set_viewport_size({"width": width, "height": 900})
            self.no_page_overflow(manager)

        # Search and movement kind intersect, rather than silently applying
        # only one filter. PHT midnight falls at 16:00 on the previous UTC day.
        form = filters(manager)
        search = form.locator('input[name="q"]')
        kind = form.locator('select[name="kind"]')
        start, end = form.locator('input[name="start"]'), form.locator('input[name="end"]')
        clear = form.get_by_role("button", name="Clear filters", exact=True)
        search.fill(prefix + " actor")
        check_rows(manager, history[1:])
        kind.select_option("Receipt")
        self.expect(table).to_contain_text("No matching movements.")
        self.expect(rows(manager)).to_have_count(0)
        clear.click()
        start.fill("2026-01-03")
        end.fill("2026-01-03")
        check_rows(manager, history[:2])
        kind.select_option("Adjustment")
        check_rows(manager, history[1:2])
        start.fill("2026-01-04")
        self.expect(main(manager)).to_contain_text("Check the movement filters and date range.")
        self.expect(rows(manager)).to_have_count(0)
        self.expect(main(manager)).not_to_contain_text("No matching movements.")
        clear.click()
        search.fill(prefix + " recount")
        check_rows(manager, history[1:2])

        # A rejected/malformed ledger must not replace the valid balance with
        # false zero or show stale movements; a retry retains the filter.
        def unavailable(route):
            route.fulfill(status=503, json={"detail": "Synthetic ledger outage"})

        def bad_movement(route):
            reply = route.fetch().json()
            route.fulfill(json=[{**reply[0], "listing_id": ids["Foreign"],
                                 "reason": prefix + " foreign movement"}])

        def duplicate(route):
            reply = route.fetch().json()
            route.fulfill(json=[reply[0], reply[0]])

        for intercept in (unavailable, bad_movement, duplicate):
            with self.subTest(ledger_error=intercept.__name__):
                manager.route(ledger_pattern, intercept)
                try:
                    refresh(manager)
                    ledger_failed(manager, stock)
                finally:
                    manager.unroute(ledger_pattern, intercept)
                main(manager).get_by_role("button", name="Retry ledger", exact=True).click()
                balance(manager, stock)
                self.expect(search).to_have_value(prefix + " recount")
                check_rows(manager, history[1:2])

        # Empty listing is not a failed or filtered ledger; opening it must
        # not reuse search text from the other listing.
        self.go(manager, "Inventory", 1440)
        main(manager).locator(f'[data-act="mg-stock:{ids["Empty"]}"]').click()
        balance(manager, empty)
        self.expect(filters(manager).locator('input[name="q"]')).to_have_value("")
        self.expect(main(manager)).to_contain_text("No recorded movements.")
        self.expect(main(manager)).not_to_contain_text("No matching movements.")
        self.expect(main(manager).locator(".mg-ledger-error")).to_have_count(0)
        self.go(manager, "Inventory", 1440)
        main(manager).locator(f'[data-act="mg-stock:{stock_id}"]').click()
        balance(manager, stock)
        self.expect(search).to_have_value(prefix + " recount")
        check_rows(manager, history[1:2])

        # A malformed inventory snapshot is the primary gate. It never
        # authorizes a ledger request or stock adjustment, even on refresh.
        def bad_inventory(route):
            reply = route.fetch().json()
            route.fulfill(json=[*reply, {**reply[0], "id": ids["Foreign"], "store_id": 2,
                                        "name": prefix + " foreign inventory"}])

        reads_before = len([r for r in manager_requests if urlsplit(r.url).path == "/api/v1" + stock_path])
        manager.route(inventory_pattern, bad_inventory)
        try:
            main(manager).get_by_role("button", name="Refresh inventory", exact=True).click()
            self.expect(main(manager).locator(".workspace-error")).to_contain_text("Inventory data unavailable")
            self.expect(main(manager).locator(".mg-stat")).to_have_count(0)
            self.expect(main(manager).locator('[data-act^="adjust:"]')).to_have_count(0)
            self.expect(rows(manager)).to_have_count(0)
            self.expect(main(manager)).not_to_contain_text(prefix + " foreign inventory")
            self.assertEqual(len([r for r in manager_requests if urlsplit(r.url).path == "/api/v1" + stock_path]),
                             reads_before)
        finally:
            manager.unroute(inventory_pattern, bad_inventory)
        main(manager).get_by_role("button", name="Retry", exact=True).click()
        balance(manager, stock)
        self.expect(search).to_have_value(prefix + " recount")
        check_rows(manager, history[1:2])
        self.assertTrue(all(r.method == "GET" for r in manager_requests))

        # Staff access and direct reloads run through the same ledger checks,
        # but never expose manager controls or the adjustment-review route.
        staff = self.start_role("staff", 360)
        self.assertEqual(get(staff, stock_path), history)
        staff_requests = []
        staff.on("request", lambda r: staff_requests.append(r) if "/api/v1/" in r.url else None)
        staff.goto(self.url + stock_route)
        staff.reload()
        balance(staff, stock)
        check_rows(staff, history)
        self.expect(main(staff).locator('[data-act^="adjust:"]')).to_have_count(0)
        self.expect(main(staff).locator('[data-act^="edit:"]')).to_have_count(0)
        self.no_page_overflow(staff)

        def wrong_order(route):
            reply = route.fetch().json()
            route.fulfill(json=list(reversed(reply)))

        def zero_delta(route):
            reply = route.fetch().json()
            route.fulfill(json=[{**reply[0], "delta": 0}])

        for intercept in (wrong_order, zero_delta):
            with self.subTest(staff_ledger_error=intercept.__name__):
                staff.route(ledger_pattern, intercept)
                try:
                    staff.reload()
                    ledger_failed(staff, stock)
                    self.expect(main(staff).locator('[data-act^="adjust:"]')).to_have_count(0)
                finally:
                    staff.unroute(ledger_pattern, intercept)
                main(staff).get_by_role("button", name="Retry ledger", exact=True).click()
                balance(staff, stock)
                check_rows(staff, history)

        self.assertTrue(all(r.method == "GET" for r in staff_requests))
        with sqlite3.connect(self.fixture_db) as db:
            self.assertEqual(db.execute("SELECT id,on_hand,reserved FROM listings ORDER BY id").fetchall(),
                             initial_stock)
            self.assertEqual(db.execute("SELECT * FROM movements ORDER BY id").fetchall(), initial_movements)
            self.assertEqual(db.execute("SELECT * FROM audit ORDER BY id").fetchall(), initial_audit)

    def test_store_settings_verified_identity_navigation_and_recovery(self):
        # All records come from the disposable, loopback SQLite fixture. Demo
        # authentication creates sessions as usual; the settings/navigation
        # interactions themselves must never mutate any API or business record.
        business_tables = ("stores", "users", "listings", "suppliers", "pos",
                           "receipts", "orders", "order_lines", "movements",
                           "audit", "notifications", "idempotency")

        def business_snapshot():
            with sqlite3.connect(self.fixture_db) as db:
                return {table: db.execute(f"SELECT * FROM {table} ORDER BY rowid").fetchall()
                        for table in business_tables}

        before = business_snapshot()
        manager = self.start_role("manager", 390)
        token = manager.evaluate("sessionStorage.getItem('agri_token')")
        result = manager.request.get(self.url + "/api/v1/me",
                                     headers={"Authorization": "Bearer " + token})
        self.assertEqual(result.status, 200)
        account = result.json()
        self.assertEqual(account["role"], "manager")
        self.assertGreater(account["store_id"], 0)
        self.assertTrue(account["store_name"].strip())

        requests = []

        def track(p):
            p.on("request", lambda req: requests.append((req.method, urlsplit(req.url).path))
                 if "/api/v1/" in req.url else None)

        track(manager)
        identity_pattern = "**/api/v1/me"
        settings_hash = "#/store-settings"
        main = manager.locator("#main")
        verification = main.locator(".mg-settings-identity")
        failure = main.locator(".mg-settings-error")
        refresh = main.get_by_role("button", name="Refresh identity", exact=True)
        retry = main.get_by_role("button", name="Retry verification", exact=True)
        shortcuts = (
            ("Manage listing thresholds", "Catalog", "Product catalog", "#/catalog"),
            ("View stock alerts", "Stock alerts", "Stock alerts", "#/stock-alerts"),
            ("Manage staff", "Staff", "Store staff", "#/staff"),
        )

        def verified():
            self.ready(manager, "Store settings")
            self.expect(verification).to_be_visible()
            self.expect(verification.get_by_text("Verified", exact=True)).to_be_visible()
            values = verification.locator(".mg-details dd")
            self.expect(values).to_have_count(3)
            self.expect(values.nth(0)).to_have_text(account["store_name"])
            self.expect(values.nth(1)).to_have_text(re.compile(r"^#?" + str(account["store_id"]) + r"$"))
            self.expect(values.nth(2)).to_have_text("Store manager")
            self.expect(failure).to_have_count(0)
            self.expect(refresh).to_have_attribute("data-act", "mg-settings-refresh")
            for label, nav, _, _ in shortcuts:
                link = main.get_by_role("button", name=label, exact=True)
                self.expect(link).to_be_visible()
                self.expect(link).to_have_attribute("data-act", "nav:" + nav)
            # Missing store-level APIs must be represented as unavailable,
            # not filled with invented store data or editable form controls.
            for field in ("contact", "hours", "pickup", "delivery", "polic(?:y|ies)"):
                self.expect(main).to_contain_text(re.compile(field, re.I))
            self.expect(main).to_contain_text(re.compile("not available yet", re.I))
            self.expect(main.locator("input, textarea, select, form")).to_have_count(0)
            self.no_page_overflow(manager)

        def assert_failed():
            self.ready(manager, "Store settings")
            self.expect(failure).to_be_visible()
            self.expect(verification).to_have_count(0)
            self.expect(main.locator(".mg-details")).to_have_count(0)
            self.expect(main).not_to_contain_text("S09 foreign payload")
            self.expect(main).not_to_contain_text("S09 synthetic outage")
            self.expect(main).not_to_contain_text(account["store_name"])
            self.expect(main.get_by_text("Verified", exact=True)).to_have_count(0)
            self.expect(refresh).to_have_count(0)
            self.expect(retry).to_be_visible()
            self.expect(retry).to_have_attribute("data-act", "mg-settings-refresh")
            for label, nav, _, _ in shortcuts:
                self.expect(main.locator(f'[data-act="nav:{nav}"]')).to_have_count(0)
                self.expect(main.get_by_role("button", name=label, exact=True)).to_have_count(0)
            self.no_page_overflow(manager)

        def identity_response(response):
            return urlsplit(response.url).path == "/api/v1/me"

        self.go(manager, "Store settings", 390)
        verified()
        for width in (360, 390, 768, 1440):
            manager.set_viewport_size({"width": width, "height": 900})
            verified()

        # Fresh GET on reload and on the dedicated refresh action. No cached
        # state from a different manager or store may be displayed as verified.
        manager.reload()
        verified()
        self.assertEqual(manager.evaluate("location.hash"), settings_hash)
        with manager.expect_response(identity_response) as refreshed:
            refresh.click()
        self.assertEqual(refreshed.value.status, 200)
        verified()

        def unavailable(route):
            route.fulfill(status=503, json={"detail": "S09 synthetic outage"})

        def corrupt_identity(changes):
            def intercept(route):
                response = route.fetch()
                route.fulfill(json={**response.json(), **changes})
            return intercept

        cases = (
            ("503", unavailable),
            ("malformed object", lambda route: route.fulfill(json=[])),
            ("malformed actor id", corrupt_identity({"id": str(account["id"])})),
            ("different actor", corrupt_identity({"id": account["id"] + 100000})),
            ("foreign store", corrupt_identity({"store_id": account["store_id"] + 100000,
                                                "store_name": "S09 foreign payload"})),
            ("wrong role", corrupt_identity({"role": "staff"})),
            ("inactive account", corrupt_identity({"active": 0})),
            ("blank store name", corrupt_identity({"store_name": "   "})),
            ("different store name", corrupt_identity({"store_name": "S09 foreign payload"})),
        )
        for name, intercept in cases:
            with self.subTest(verification_failure=name):
                manager.route(identity_pattern, intercept)
                try:
                    with manager.expect_response(identity_response):
                        refresh.click()
                    assert_failed()
                finally:
                    manager.unroute(identity_pattern, intercept)
                with manager.expect_response(identity_response) as recovered:
                    retry.click()
                self.assertEqual(recovered.value.status, 200)
                verified()
                self.expect(main).to_be_focused()

        # Existing destinations are genuine management screens and retain
        # their established routing. Opening a destination is read-only.
        for label, nav, heading, route_hash in shortcuts:
            main.get_by_role("button", name=label, exact=True).click()
            self.ready(manager, heading)
            self.assertEqual(manager.evaluate("location.hash"), route_hash)
            self.expect(manager.locator(f'#sidebar [data-act="nav:{nav}"]')).to_have_attribute(
                "aria-current", "page")
            self.go(manager, "Store settings", 1440)
            verified()

        # A direct or reloaded store settings URL must resolve only for a
        # manager; an authorized account in another role never sees S09.
        for role in ("staff", "farmer", "admin"):
            with self.subTest(excluded_role=role):
                other = self.start_role(role, 360)
                track(other)
                other.goto(self.url + "/" + settings_hash)
                other.reload()
                self.ready(other)
                self.assertNotEqual(other.evaluate("location.hash"), settings_hash)
                self.expect(other.locator('[data-act="nav:Store settings"]')).to_have_count(0)
                self.expect(other.locator(".mg-settings-identity, .mg-settings-error")).to_have_count(0)
                self.expect(other.locator('[data-act="mg-settings-refresh"]')).to_have_count(0)

        self.assertTrue(any(path == "/api/v1/me" for _, path in requests))
        self.assertEqual([(method, path) for method, path in requests if method != "GET"], [])
        self.assertEqual(business_snapshot(), before)

    def test_manager_catalog_stock_and_farmer_price_snapshot(self):
        manager = self.start_role("manager", 1024)
        self.go(manager, "Catalog", 1024)
        manager.get_by_role("button", name="Add listing", exact=True).click()
        self.ready(manager, "New product listing")
        name, sku = "QA synthetic stock item", "QA-STOCK-UNIQUE"
        manager.get_by_label("Product name").fill(name)
        manager.get_by_label("SKU", exact=True).fill(sku)
        manager.locator('#mg-listing-form select[name="category"]').select_option(label="Tools")
        manager.get_by_label("Unit / pack").fill("piece")
        manager.get_by_label("Selling price (PHP)").fill("100")
        manager.get_by_label("Low-stock threshold").fill("3")

        # A committed creation with an interrupted response must route to
        # a review state, not automatically retry or invent a result.
        pattern = "**/api/v1/listings"
        creations, creation_attempts = [], []
        def lose_listing(route):
            if route.request.method != "POST":
                route.continue_()
                return
            creation_attempts.append((route.request.headers.get("idempotency-key"), route.request.post_data))
            response = route.fetch()
            creations.append((response.status, response.json()))
            if len(creations)==1:
                route.abort()
            else:
                route.fulfill(response=response)
        manager.route(pattern, lose_listing)
        manager.get_by_role("button", name="Create listing", exact=True).click()
        self.ready(manager, "Product catalog")
        self.assertEqual(len(creations), 1)
        self.assertEqual(creations[0][0], 200)
        listing_id = creations[0][1]["id"]
        warning = manager.locator(".mg-write-warning")
        self.expect(warning).to_contain_text("Listing change not confirmed")
        self.expect(warning).to_contain_text(sku)
        self.expect(manager.get_by_role("button", name="Add listing", exact=True)).to_have_count(0)
        self.expect(manager.locator('[data-mg-table="catalog"] tbody tr').filter(has_text=sku)).to_have_count(1)
        # Reload the authenticated tab rather than just re-rendering its page.
        # No mutation may be sent until the user explicitly requests recovery.
        manager.reload()
        self.ready(manager, "Product catalog")
        self.expect(warning).to_contain_text("Listing change not confirmed")
        self.expect(warning).to_contain_text(sku)
        self.expect(manager.get_by_role("button", name="Add listing", exact=True)).to_have_count(0)
        self.assertEqual(len(creations), 1)
        manager.get_by_role("button", name="View current listing", exact=True).click()
        self.ready(manager, name)
        self.expect(manager.locator(".mg-write-warning")).to_be_visible()
        manager.get_by_role("button", name="Retry original listing creation", exact=True).click()
        self.ready(manager, name)
        self.expect(warning).to_have_count(0)
        self.assertEqual(len(creations),2)
        self.assertEqual(creations[0],creations[1])
        self.assertTrue(creation_attempts[0][0])
        self.assertEqual(creation_attempts[0],creation_attempts[1])
        self.assertEqual(creations[0][1]["request_key"],creation_attempts[0][0])
        self.assertIsNone(manager.evaluate('sessionStorage.getItem("agri_pending_listing_create")'))
        with sqlite3.connect(self.fixture_db) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM audit WHERE entity='Listing' AND ref=? AND action='Created'",(listing_id,)).fetchone()[0],1)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM notifications WHERE message LIKE ? AND stock_store_id=1",("%"+sku+"%",)).fetchone()[0],
                             db.execute("SELECT COUNT(*) FROM users WHERE store_id=1 AND role IN ('manager','staff') AND active=1").fetchone()[0])
        manager.unroute(pattern, lose_listing)
        manager.get_by_role("button", name="View inventory", exact=True).click()
        self.ready(manager, name)
        self.expect(manager.locator(".mg-stat").filter(has_text="On hand").locator("strong")).to_have_text("0")

        # Simulate an ambiguous gateway response after the first real
        # adjustment commits. The exact request is recoverable from detail.
        adjust_pattern = f"**/api/v1/inventory/{listing_id}/adjust"
        attempts, responses = [], []
        def lose_adjustment(route):
            request = route.request
            attempts.append((request.headers.get("idempotency-key"), request.post_data))
            if len(attempts) == 1:
                responses.append(route.fetch().status)
                route.fulfill(status=408, content_type="application/json", body='{"detail":"Synthetic gateway timeout"}')
            else:
                route.continue_()
        manager.route(adjust_pattern, lose_adjustment)
        manager.get_by_role("button", name="Adjust stock", exact=True).click()
        self.ready(manager, "Adjust stock")
        manager.get_by_label("Quantity", exact=True).fill("6")
        manager.get_by_label("Adjustment reason").fill("QA opening count")
        manager.get_by_role("button", name="Post adjustment", exact=True).click()
        self.ready(manager, name)
        self.assertEqual(responses, [200])
        self.expect(manager.locator(".mg-stat").filter(has_text="On hand").locator("strong")).to_have_text("6")
        manager.get_by_role("button", name="Recover adjustment", exact=True).click()
        self.ready(manager, "Adjust stock")
        self.expect(manager.get_by_label("Quantity", exact=True)).to_have_value("6")
        self.expect(manager.get_by_label("Quantity", exact=True)).to_be_disabled()
        manager.get_by_role("button", name="Retry same adjustment", exact=True).click()
        self.ready(manager, name)
        self.assertTrue(attempts[0][0])
        self.assertEqual(len(attempts), 2)
        self.assertEqual(attempts[0], attempts[1])
        self.expect(manager.locator("#main tbody tr").filter(has_text="QA opening count")).to_have_count(1)
        self.expect(manager.get_by_role("button", name="Recover adjustment", exact=True)).to_have_count(0)
        manager.unroute(adjust_pattern, lose_adjustment)

        # Farmer orders reserve two units and retain their initial price.
        farmer = self.start_role("farmer", 360)
        farmer.locator("#farmerSearch").fill(sku)
        self.expect(farmer.locator("#farmerCount")).to_have_text("1 products found")
        farmer.get_by_role("button", name="Details for " + name, exact=True).click()
        self.ready(farmer, name)
        farmer.locator("#farmerQty").fill("2")
        farmer.get_by_role("button", name="Add to cart", exact=True).click()
        self.go(farmer, "Cart", 360)
        farmer.get_by_role("button", name="Proceed to checkout").click()
        self.ready(farmer, "Checkout")
        farmer.get_by_label("Contact details").fill("Synthetic inventory QA")
        farmer.get_by_role("button", name="Submit order", exact=True).click()
        self.ready(farmer, "Order submitted")
        ref = farmer.locator(".farmer-confirm-ref strong").inner_text()
        farmer.get_by_role("button", name="View order", exact=True).click()
        self.ready(farmer, ref)

        manager.reload()
        self.ready(manager, name)
        self.expect(manager.locator(".mg-stat").filter(has_text="Reserved").locator("strong")).to_have_text("2")
        self.expect(manager.locator(".mg-stat").filter(has_text="Available").locator("strong")).to_have_text("4")
        manager.get_by_role("button", name="Adjust stock", exact=True).click()
        self.ready(manager, "Adjust stock")
        manager.locator('#mg-adjust-form select[name="direction"]').select_option(value="-1")
        manager.get_by_label("Quantity", exact=True).fill("5")
        manager.get_by_label("Adjustment reason").fill("QA recount")
        self.assertFalse(manager.get_by_label("Quantity", exact=True).evaluate("(el) => el.checkValidity()"))
        manager.get_by_label("Quantity", exact=True).fill("1")
        self.assertTrue(manager.get_by_label("Quantity", exact=True).evaluate("(el) => el.checkValidity()"))
        manager.get_by_role("button", name="Post adjustment", exact=True).click()
        self.ready(manager, name)
        self.expect(manager.locator(".mg-stat").filter(has_text="On hand").locator("strong")).to_have_text("5")
        self.expect(manager.locator(".mg-stat").filter(has_text="Reserved").locator("strong")).to_have_text("2")
        self.expect(manager.locator(".mg-stat").filter(has_text="Available").locator("strong")).to_have_text("3")

        self.go(manager, "Notifications", 1024)
        low_notice=manager.locator("#noticeList .notification-item").filter(has_text=sku).filter(has_text="Low stock")
        self.expect(low_notice).to_have_count(1)
        self.expect(low_notice).to_contain_text("3 piece available")
        low_notice.get_by_role("button",name="View stock alerts",exact=True).click()
        self.ready(manager,"Stock alerts")
        manager.get_by_label("Search product or SKU").fill(sku)
        self.expect(manager.locator('[data-mg-table="alerts"] tbody tr')).to_have_count(1)
        self.expect(manager.locator('[data-mg-table="alerts"] tbody tr')).to_contain_text("Low stock")
        manager.get_by_role("button", name="Details for " + name, exact=True).click()
        self.ready(manager, name)
        manager.get_by_role("button", name="View listing", exact=True).click()
        self.ready(manager, name)
        manager.get_by_role("button", name="Edit listing", exact=True).click()
        self.ready(manager, "Edit listing")
        self.expect(manager.get_by_label("SKU", exact=True)).to_have_attribute("readonly", "")
        manager.get_by_label("Selling price (PHP)").fill("150")
        manager.get_by_role("button", name="Save changes", exact=True).click()
        self.ready(manager, name)
        self.expect(manager.locator(".mg-details")).to_contain_text("150.00")

        farmer.reload()
        self.ready(farmer, ref)
        self.expect(farmer.locator(".ou-farmer-items > li").filter(has_text=name)).to_contain_text("100.00")
        self.expect(farmer.locator(".ou-farmer-items > li").filter(has_text=name)).not_to_contain_text("150.00")
        self.go(farmer, "Browse", 360)
        farmer.locator("#farmerSearch").fill(sku)
        self.expect(farmer.locator(".farmer-product")).to_contain_text("150.00")

        staff = self.start_role("staff", 768)
        self.go(staff, "Inventory", 768)
        staff.locator(f'[data-act="mg-stock:{listing_id}"]').click()
        self.ready(staff, name)
        self.expect(staff.get_by_role("button", name="Adjust stock", exact=True)).to_have_count(0)
        self.expect(staff.locator("#main tbody tr").filter(has_text="QA opening count")).to_have_count(1)
        self.expect(staff.locator("#main tbody tr").filter(has_text="QA recount")).to_have_count(1)
        self.go(staff,"Notifications",768)
        self.expect(staff.locator("#noticeList .notification-item").filter(has_text=sku).filter(has_text="Low stock")).to_have_count(1)
        self.go(farmer,"Notifications",360)
        self.expect(farmer.locator("#noticeList")).not_to_contain_text(sku)

    def test_manager_fulfillment_and_uncertain_return_recovery(self):
        page = self.start_role("manager", 1024)
        self.go(page, "Orders", 1024)
        page.get_by_label("Search orders").fill("ORD-0004")
        page.get_by_role("button", name="View ORD-0004", exact=True).click()
        self.ready(page, "ORD-0004")

        def perform(button, heading, notes=None):
            page.get_by_role("button", name=button, exact=True).click()
            self.ready(page, heading)
            if notes is not None:
                page.locator('[name="notes"]').fill(notes)
            page.locator('#ou-operation-form button[type="submit"]').click()
            self.ready(page, "ORD-0004")

        status = page.locator(".ou-detail-top .pill")
        perform("Confirm order", "Confirm order")
        self.expect(status).to_have_text("Confirmed")
        perform("Record payment", "Record payment")
        self.expect(status).to_have_text("Confirmed")
        self.expect(page.locator(".ou-detail-right").get_by_text("Paid", exact=True)).to_be_visible()
        perform("Mark ready", "Prepare order")
        self.expect(status).to_have_text("Ready")
        perform("Complete handover", "Complete handover", "Synthetic pickup")
        self.expect(status).to_have_text("Completed")
        self.expect(page.locator("#main")).to_contain_text("Synthetic pickup")

        # Let the server commit a real return, then simulate a lost response.
        # Recovery must remain available even though no units remain eligible.
        pattern = "**/api/v1/orders/4/return"
        attempts, first_response = [], []
        def lose_first_response(route):
            request = route.request
            attempts.append((request.headers.get("idempotency-key"), request.post_data))
            if len(attempts) == 1:
                first_response.append(route.fetch().status)
                route.abort()
            else:
                route.continue_()
        page.route(pattern, lose_first_response)
        page.get_by_role("button", name="Record return for Complete fertilizer 14-14-14").click()
        self.ready(page, "Record accepted return")
        page.get_by_label("Accepted quantity").fill("1")
        page.locator('[name="reason"]').fill("Synthetic inspection")
        page.locator('#ou-operation-form button[type="submit"]').click()
        self.ready(page, "ORD-0004")
        self.expect(page.locator(".ou-recovery")).to_contain_text("Unconfirmed order request")
        self.expect(page.locator(".ou-returns")).to_have_count(0)
        self.assertEqual(first_response, [200])
        page.get_by_role("button", name="Recover record accepted return", exact=True).click()
        self.ready(page, "Recover record accepted return")
        self.expect(page.locator(".ou-recovery")).to_contain_text("Synthetic inspection")
        self.expect(page.locator('[name="reason"]')).to_have_count(0)
        page.get_by_role("button", name="Retry same request", exact=True).click()
        self.ready(page, "ORD-0004")
        self.expect(page.locator(".ou-recovery")).to_have_count(0)
        self.expect(page.locator(".ou-returns")).to_have_count(0)
        self.assertEqual(len(attempts), 2)
        self.assertTrue(attempts[0][0])
        self.assertEqual(attempts[0], attempts[1])
        page.unroute(pattern, lose_first_response)
        self.go(page, "Inventory", 1024)
        page.locator('[data-act="mg-stock:2"]').click()
        self.ready(page, "Complete fertilizer 14-14-14")
        rows = page.locator("#main tbody tr").filter(has_text="ORD-4")
        self.expect(rows.filter(has_text="Issue")).to_have_count(1)
        self.expect(rows.filter(has_text="Return")).to_have_count(1)

    def test_order_mutation_acknowledgement_and_exact_replay(self):
        # All writes reach only the class's isolated SQLite loopback server.
        # Use a uniquely identified order, authentic role tokens and real
        # idempotency/stock transactions; inject only response failures.
        import json
        staff = self.start_role("staff", 390)
        manager = self.start_role("manager", 1024)
        farmer = self.start_role("farmer", 390)
        prefix = "QA order acknowledgement " + secrets.token_hex(4)

        def call(page, path, data=None):
            headers = {"Authorization": "Bearer " + page.evaluate("sessionStorage.getItem('agri_token')")}
            if data is None:
                response = page.request.get(self.url + "/api/v1" + path, headers=headers)
            else:
                response = page.request.post(self.url + "/api/v1" + path, data=data,
                                             headers={**headers, "Idempotency-Key": secrets.token_urlsafe(18)})
            self.assertEqual(response.status, 200, response.text())
            return response.json()

        scoped_store = call(manager, "/me")["store_id"]
        item = next(x for x in call(farmer, "/listings")
                    if x["store_id"] == scoped_store and x["available"] >= 2)

        def inventory():
            return next(x for x in call(manager, "/inventory") if x["id"] == item["id"])

        initial = inventory()

        def place(contact, quantity):
            order = call(farmer, "/orders", {
                "store_id": scoped_store, "fulfillment": "Pickup", "payment_method": "Cash",
                "contact": contact, "address": "", "lines": [{
                    "listing_id": item["id"], "quantity": quantity, "expected_unit_price": item["price"]}],
            })
            order_id = order["id"]

            def restore_stock():
                current = next(x for x in call(farmer, "/orders") if x["id"] == order_id)
                if current["status"] in ("Submitted", "Confirmed", "Ready"):
                    call(farmer, f"/orders/{order_id}/cancel", {"reason": "Synthetic QA cleanup"})
                elif current["status"] == "Completed":
                    for line in current["lines"]:
                        remaining = line["qty"] - line["returned"]
                        if remaining:
                            call(manager, f"/orders/{order_id}/return", {
                                "line_id": line["id"], "qty": remaining, "reason": "Synthetic QA cleanup"})
            self.addCleanup(restore_stock)
            return order

        order = place(prefix, 2)
        order_id, line_id = order["id"], order["lines"][0]["id"]
        ref = f"ORD-{order_id:04d}"
        self.assertEqual(inventory()["reserved"], initial["reserved"] + 2)

        def view(page, width, reference):
            self.go(page, "Orders", width)
            page.get_by_label("Search orders").fill(reference)
            page.get_by_role("button", name="View " + reference, exact=True).click()
            self.ready(page, reference)

        def submit(page, button, heading, fields=None):
            page.get_by_role("button", name=button, exact=True).click()
            self.ready(page, heading)
            for name, value in (fields or {}).items():
                page.locator(f'#ou-operation-form [name="{name}"]').fill(value)
            page.locator('#ou-operation-form button[type="submit"]').click()

        view(staff, 390, ref)
        for button, heading, outcome in (
            ("Confirm order", "Confirm order", "Confirmed"),
            ("Record payment", "Record payment", "Confirmed"),
            ("Mark ready", "Prepare order", "Ready"),
        ):
            submit(staff, button, heading)
            self.ready(staff, ref)
            self.expect(staff.locator(".ou-detail-top .pill")).to_have_text(outcome)
            self.expect(staff.locator(".ou-recovery")).to_have_count(0)
        self.expect(staff.locator(".ou-detail-right").get_by_text("Paid", exact=True)).to_be_visible()

        def stock_counts():
            movements = call(manager, f"/inventory/{item['id']}/movements")
            source = [row for row in movements if row["source"] == f"ORD-{order_id}"]
            return sorted((row["kind"], row["delta"]) for row in source)

        def exercise(page, operation, button, heading, fields, expected_payload, alter_ack, alter_fresh):
            attempts, values, tampered, proof_reads, order_reads = [], [], [], [], []
            verify_next = [False]
            selected_path = f"/api/v1/orders/{order_id}"
            post_pattern = f"**{selected_path}/{operation}"
            get_pattern = "**" + selected_path

            def track_read(request):
                url = urlsplit(request.url)
                if request.method == "GET" and url.path.startswith("/api/v1/orders"):
                    order_reads.append((url.path, url.query))

            def post(route):
                request = route.request
                self.assertEqual(request.method, "POST")
                attempts.append((request.headers.get("idempotency-key"), request.post_data))
                attempt = len(attempts)
                if attempt == 3:
                    route.fulfill(status=409, json={"detail": "Synthetic rejected recovery replay"})
                    return
                response = route.fetch()
                self.assertEqual(response.status, 200)
                actual = response.json()
                values.append(actual)
                if attempt == 1:
                    route.fulfill(response=response, json=alter_ack(actual))
                else:
                    verify_next[0] = True
                    route.fulfill(response=response)

            def selected_order(route):
                # Preflight and detail refresh use this same endpoint. Only
                # the first GET immediately after a valid POST is readback.
                if not verify_next[0]:
                    route.continue_()
                    return
                verify_next[0] = False
                self.assertEqual(route.request.method, "GET")
                response = route.fetch()
                self.assertEqual(response.status, 200)
                row = response.json()
                self.assertEqual(row, values[-1])
                proof_reads.append(len(attempts))
                if len(attempts) == 2:
                    tampered.append(True)
                    route.fulfill(response=response, json=alter_fresh(row))
                else:
                    route.fulfill(response=response)

            page.on("request", track_read)
            page.route(post_pattern, post)
            page.route(get_pattern, selected_order)
            try:
                submit(page, button, heading, fields)
                for attempt in (1, 2, 3):
                    self.ready(page, ref)
                    self.expect(page.locator(".ou-recovery")).to_contain_text("Unconfirmed order request")
                    self.expect(page.locator("#toast")).not_to_contain_text(" · acknowledged")
                    self.assertEqual(len(attempts), attempt)
                    recover = "Recover " + heading.lower()
                    page.get_by_role("button", name=recover, exact=True).click()
                    self.ready(page, recover)
                    for name in fields:
                        self.expect(page.locator(f'#ou-operation-form [name="{name}"]')).to_have_count(0)
                    page.get_by_role("button", name="Retry same request", exact=True).click()
                self.ready(page, ref)
                self.expect(page.locator(".ou-recovery")).to_have_count(0)
                self.expect(page.locator("#toast")).to_have_text(heading + " · acknowledged")
                self.assertEqual(len(attempts), 4)
                self.assertEqual(len(values), 3)
                self.assertEqual(tampered, [True])
                self.assertEqual(proof_reads, [2, 4])
                # Four preflights, four detail refreshes and two fresh
                # proofs; nothing may request the legacy full order list.
                self.assertEqual(order_reads, [(selected_path, "")] * 10)
                self.assertTrue(attempts[0][0])
                self.assertEqual(json.loads(attempts[0][1]), expected_payload)
                self.assertTrue(all(attempt == attempts[0] for attempt in attempts))
                self.assertTrue(all(value == values[0] for value in values))
            finally:
                page.unroute(post_pattern, post)
                page.unroute(get_pattern, selected_order)
                page.remove_listener("request", track_read)

        notes = prefix + " handed over"
        exercise(staff, "handover", "Complete handover", "Complete handover", {"notes": notes},
                 {"notes": notes}, lambda x: {**x, "id": order_id + 100000},
                 lambda x: {**x, "notes": "Incorrect fresh handover notes"})
        self.expect(staff.locator(".ou-detail-top .pill")).to_have_text("Completed")
        self.expect(staff.locator("#main")).to_contain_text(notes)
        self.assertEqual(stock_counts(), [("Issue", -2)])
        self.assertEqual((inventory()["on_hand"], inventory()["reserved"]),
                         (initial["on_hand"] - 2, initial["reserved"]))

        view(manager, 1024, ref)
        reason = prefix + " inspected"

        def stale_return(value):
            return {**value, "lines": [
                {**line, "returned": 0} if line["id"] == line_id else line for line in value["lines"]]}

        exercise(manager, "return", "Record return for " + item["name"], "Record accepted return",
                 {"qty": "1", "reason": reason}, {"line_id": line_id, "qty": 1, "reason": reason},
                 lambda x: {"unexpected": "malformed successful response"}, stale_return)
        current = next(x for x in call(farmer, "/orders") if x["id"] == order_id)
        self.assertEqual(current["lines"][0]["returned"], 1)
        self.assertEqual((inventory()["on_hand"], inventory()["reserved"]),
                         (initial["on_hand"] - 1, initial["reserved"]))
        self.assertEqual(stock_counts(), [("Issue", -2), ("Return", 1)])

        cancelled = place(prefix + " cancellation", 1)
        cancel_ref = f"ORD-{cancelled['id']:04d}"
        view(farmer, 390, cancel_ref)
        submit(farmer, "Cancel order", "Cancel order", {"reason": prefix + " cancel"})
        self.ready(farmer, cancel_ref)
        self.expect(farmer.locator(".ou-detail-top .pill")).to_have_text("Cancelled")
        self.expect(farmer.locator(".ou-recovery")).to_have_count(0)
        self.assertEqual(inventory()["reserved"], initial["reserved"])

        with sqlite3.connect(self.fixture_db) as db:
            for operation in ("handover", "return"):
                self.assertEqual(db.execute("SELECT COUNT(*) FROM idempotency WHERE operation=?",
                                            (f"order:{order_id}:{operation}",)).fetchone()[0], 1)
                self.assertEqual(db.execute("SELECT COUNT(*) FROM audit WHERE entity='Order' AND ref=? AND action=?",
                                            (order_id, operation)).fetchone()[0], 1)

    def test_order_queue_scoped_status_filters_tracking_and_recovery(self):
        # Exercise the real workflow in the loopback test database. Compare
        # queue totals and rows to the authenticated store API, not canned UI
        # values; use interception only for explicit failure/empty cases.
        manager = self.start_role("manager", 1440)
        manager_token = manager.evaluate("sessionStorage.getItem('agri_token')")
        farmer_login = manager.request.post(self.url + "/api/v1/auth/demo-sign-in",
                                            data={"role": "farmer"})
        self.assertEqual(farmer_login.status, 200)
        farmer_token = farmer_login.json()["token"]
        prefix = "Order QA " + secrets.token_hex(4)

        def call(path, token, data=None):
            headers = {"Authorization": "Bearer " + token}
            if data is None:
                response = manager.request.get(self.url + "/api/v1" + path, headers=headers)
            else:
                response = manager.request.post(
                    self.url + "/api/v1" + path, data=data,
                    headers={**headers, "Idempotency-Key": secrets.token_urlsafe(18)})
            self.assertEqual(response.status, 200, response.text())
            return response.json()

        products = call("/listings", farmer_token)
        scoped = next(x for x in products if x["store_id"] == 1 and x["available"] >= 4)
        neighbor = next(x for x in products if x["store_id"] == 2 and x["available"] >= 1)
        fixtures = {}

        def place(label, item, fulfillment):
            record = call("/orders", farmer_token, {
                "store_id": item["store_id"],
                "lines": [{"listing_id": item["id"], "quantity": 1,
                           "expected_unit_price": item["price"]}],
                "fulfillment": fulfillment, "payment_method": "Cash",
                "contact": prefix + " " + label,
                "address": "Synthetic local test address" if fulfillment == "Delivery" else "",
            })
            fixtures[label] = record

            def restore_stock(id=record["id"]):
                latest = next(x for x in call("/orders", farmer_token) if x["id"] == id)
                if latest["status"] in ("Submitted", "Confirmed", "Ready"):
                    call(f"/orders/{id}/cancel", farmer_token, {"reason": "Synthetic QA cleanup"})
                elif latest["status"] == "Completed":
                    for line in latest["lines"]:
                        remaining = line["qty"] - line["returned"]
                        if remaining:
                            call(f"/orders/{id}/return", manager_token, {
                                "line_id": line["id"], "qty": remaining,
                                "reason": "Synthetic QA cleanup"})
            self.addCleanup(restore_stock)

        place("Submitted", scoped, "Pickup")
        place("Confirmed", scoped, "Delivery")
        place("Ready", scoped, "Delivery")
        place("Completed", scoped, "Delivery")
        place("Foreign", neighbor, "Delivery")

        def transition(label, action, data):
            record = call(f"/orders/{fixtures[label]['id']}/{action}", manager_token, data)
            fixtures[label] = record

        transition("Confirmed", "confirm", {})
        transition("Ready", "confirm", {})
        transition("Ready", "prepare", {})
        transition("Completed", "confirm", {})
        transition("Completed", "prepare", {})
        transition("Completed", "payment", {"payment_status": "Paid"})
        transition("Completed", "handover", {"notes": "Synthetic delivery handover"})
        orders = call("/orders", manager_token)
        ids = {o["id"] for o in orders}
        self.assertTrue(all(o["store_id"] == 1 for o in orders))
        self.assertNotIn(fixtures["Foreign"]["id"], ids)
        priority = ("Submitted", "Confirmed", "Ready", "Completed", "Cancelled")
        first_page_ids = {o["id"] for o in sorted(
            orders, key=lambda o: (priority.index(o["status"]), -o["id"]))[:10]}
        counts = {status: sum(o["status"] == status for o in orders)
                  for status in ("Submitted", "Confirmed", "Ready", "Completed")}

        self.go(manager, "Orders", 1440)
        self.ready(manager, "Orders queue")

        def card(page, status):
            return page.locator(f'[data-ou-status="{status}"]')

        def check_summary(page):
            labels = {"Submitted": "Awaiting confirmation", "Confirmed": "Processing",
                      "Ready": "Ready for handover", "Completed": "Completed"}
            for status, label in labels.items():
                metric = card(page, status)
                self.expect(metric).to_contain_text(label)
                self.expect(metric.locator("strong")).to_have_text(f"{counts[status]:,}")

        def rows(page, expected):
            buttons = page.locator('#ou-results [data-act^="order:"]')
            self.expect(page.locator("#ou-results")).not_to_have_attribute("aria-busy", "true")
            self.expect(buttons).to_have_count(len(expected))
            for oid in expected:
                self.expect(page.locator(f'#ou-results [data-act="order:{oid}"]')).to_have_count(1)
            return set(page.locator('#ou-results [data-act^="order:"]').evaluate_all(
                "(buttons) => buttons.map(b => Number(b.dataset.act.split(':')[1]))"))

        def ref(label):
            return f"ORD-{fixtures[label]['id']:04d}"

        def track(page, label):
            page.locator(f'#ou-results [data-ou-track="{fixtures[label]["id"]}"]').click()
            self.expect(page.locator("#ou-tracking")).to_contain_text(ref(label))

        def clear(page):
            page.locator("#ou-filters").get_by_role("button", name="Clear filters", exact=True).click()
            self.expect(page.locator("#ou-filters [name='status']")).to_have_value("")
            self.expect(page.locator("#ou-filters [name='q']")).to_have_value("")
            self.assertEqual(rows(page, first_page_ids), first_page_ids)

        check_summary(manager)
        self.assertEqual(rows(manager, first_page_ids), first_page_ids)
        self.expect(manager.locator("#ou-results")).not_to_contain_text(ref("Foreign"))
        filters = manager.locator("#ou-filters")
        filters.get_by_label("Search orders").fill(prefix)
        fixture_ids = {fixtures[label]["id"] for label in counts}
        self.assertEqual(rows(manager, fixture_ids), fixture_ids)

        # Choose the actual delivered/handed-over order rather than a copied
        # prototype timeline; payment and fulfillment remain independent.
        track(manager, "Completed")
        panel = manager.locator("#ou-tracking")
        self.expect(panel.locator('[aria-current="step"]')).to_contain_text("Completed")
        self.expect(panel).to_contain_text("Dispatch and in-transit tracking are not available.")
        self.expect(panel).not_to_contain_text("Out for delivery")
        self.expect(panel).not_to_contain_text("Synthetic local test address")

        card(manager, "Ready").click()
        self.expect(card(manager, "Ready")).to_have_attribute("aria-pressed", "true")
        self.expect(filters.locator('[name="status"]')).to_have_value("Ready")
        self.assertEqual(rows(manager, {fixtures["Ready"]["id"]}), {fixtures["Ready"]["id"]})
        self.expect(panel).to_contain_text(ref("Ready"))
        self.expect(panel.locator('[aria-current="step"]')).to_contain_text("Ready for handover")
        self.expect(panel).to_contain_text("Time not recorded separately")
        filters.locator('[name="fulfillment"]').select_option("Pickup")
        self.expect(manager.locator("#ou-results")).to_contain_text("No orders match")
        self.assertEqual(rows(manager, set()), set())
        self.expect(panel).not_to_contain_text(ref("Ready"))
        self.expect(card(manager, "Ready").locator("strong")).to_have_text(f"{counts['Ready']:,}")
        filters.locator('[name="fulfillment"]').select_option("Delivery")
        self.assertEqual(rows(manager, {fixtures["Ready"]["id"]}), {fixtures["Ready"]["id"]})
        card(manager, "Ready").click()
        self.expect(card(manager, "Ready")).to_have_attribute("aria-pressed", "false")
        self.expect(filters.locator('[name="status"]')).to_have_value("")
        self.assertEqual(rows(manager, {fixtures["Confirmed"]["id"], fixtures["Ready"]["id"],
                                         fixtures["Completed"]["id"]}), {fixtures["Confirmed"]["id"], fixtures["Ready"]["id"],
                                         fixtures["Completed"]["id"]})
        filters.locator('[name="payment"]').select_option("Paid")
        self.assertEqual(rows(manager, {fixtures["Completed"]["id"]}), {fixtures["Completed"]["id"]})
        self.expect(panel).to_contain_text(ref("Completed"))
        from datetime import datetime, timedelta, timezone
        pht_day = datetime.fromisoformat(fixtures["Completed"]["created"]).astimezone(
            timezone(timedelta(hours=8))).date().isoformat()
        filters.locator('[name="from"]').fill(pht_day)
        filters.locator('[name="to"]').fill(pht_day)
        self.assertEqual(rows(manager, {fixtures["Completed"]["id"]}), {fixtures["Completed"]["id"]})
        total_cents = fixtures["Completed"]["total"]
        self.expect(manager.locator("#ou-results tbody tr")).to_contain_text(
            f"₱{total_cents // 100:,}.{total_cents % 100:02d}")
        # A reversed date range must hide previously actionable rows and
        # tracking, not leave stale data behind while showing a form error.
        filters.locator('[name="from"]').fill("2099-12-31")
        filters.locator('[name="to"]').fill("2000-01-01")
        self.expect(filters.locator("#ou-filter-error")).to_have_text(
            "Start date must not be after end date.")
        self.assertEqual(rows(manager, set()), set())
        self.expect(manager.locator('#ou-results [data-ou-track]')).to_have_count(0)
        self.expect(panel).not_to_contain_text(ref("Completed"))
        for status in counts:
            self.expect(card(manager, status).locator("strong")).to_have_text("—")
        clear(manager)
        manager.locator("#ou-filters").get_by_label("Search orders").fill(prefix)
        self.assertEqual(rows(manager, fixture_ids), fixture_ids)

        # Resize with both the queue and the real tracking preview displayed.
        track(manager, "Confirmed")
        for width in (1024, 768, 390, 1440):
            manager.set_viewport_size({"width": width, "height": 900})
            self.expect(panel).to_be_visible()
            self.expect(panel).to_contain_text(ref("Confirmed"))
            self.no_page_overflow(manager)
        manager.get_by_role("button", name="View " + ref("Confirmed"), exact=True).click()
        self.ready(manager, ref("Confirmed"))
        self.expect(manager.get_by_role("button", name="Mark ready", exact=True)).to_be_visible()

        staff = self.start_role("staff", 390)
        self.go(staff, "Orders", 390)
        self.ready(staff, "Orders queue")
        self.assertEqual(rows(staff, first_page_ids), first_page_ids)
        check_summary(staff)
        self.expect(staff.locator("#ou-results")).not_to_contain_text(ref("Foreign"))
        staff.locator("#ou-filters").get_by_label("Search orders").fill(prefix)
        card(staff, "Ready").click()
        self.assertEqual(rows(staff, {fixtures["Ready"]["id"]}), {fixtures["Ready"]["id"]})
        self.expect(staff.locator("#ou-tracking")).to_contain_text(ref("Ready"))
        selected_reads, selected_writes = [], []
        def track_selected(req):
            path = urlsplit(req.url).path
            if path.startswith("/api/v1/orders"):
                if req.method == "GET":
                    selected_reads.append(path)
                else:
                    selected_writes.append((req.method, path))
        staff.on("request", track_selected)
        selected_path = f"/api/v1/orders/{fixtures['Ready']['id']}"
        staff.get_by_role("button", name="View " + ref("Ready"), exact=True).click()
        self.ready(staff, ref("Ready"))
        self.expect(staff.get_by_role("button", name="Complete handover", exact=True)).to_be_visible()
        self.expect(staff.get_by_role("button", name="Record return", exact=True)).to_have_count(0)
        self.assertEqual(selected_reads, [selected_path])

        # A forged store-scoped detail may not open an action form. The
        # actual selected-order endpoint must be reread before preflight.
        def foreign_detail(route):
            route.fulfill(status=200, json=fixtures["Foreign"])
        staff.route("**" + selected_path, foreign_detail)
        try:
            staff.get_by_role("button", name="Complete handover", exact=True).click()
            self.expect(staff.locator("#main .workspace-error")).to_contain_text("Order data unavailable")
            self.expect(staff.locator("#ou-operation-form")).to_have_count(0)
            self.expect(staff.locator("#main")).not_to_contain_text(ref("Foreign"))
        finally:
            staff.unroute("**" + selected_path, foreign_detail)
        staff.get_by_role("button", name="Retry", exact=True).click()
        self.ready(staff, "Complete handover")
        self.expect(staff.locator("#ou-operation-form")).to_be_visible()
        self.assertEqual(selected_reads, [selected_path, selected_path, selected_path])
        self.assertEqual(selected_writes, [])
        staff.get_by_role("button", name="Back to order", exact=True).click()
        self.ready(staff, ref("Ready"))
        self.assertEqual(selected_reads, [selected_path] * 4)
        staff.get_by_role("button", name="Back to orders", exact=True).click()
        self.ready(staff, "Orders queue")
        clear(staff)

        # The existing manager/staff identities must not retrieve another
        # store's record, even by direct link. Same record is valid for its
        # farmer, but each scoped store read is genuinely denied by the API.
        foreign_id = fixtures["Foreign"]["id"]
        denied_path = f"/api/v1/orders/{foreign_id}"
        for actor in (manager, staff):
            with actor.expect_response(lambda response: urlsplit(response.url).path == denied_path) as blocked:
                actor.goto(self.url + f"/#/order-detail/{foreign_id}")
            self.assertEqual(blocked.value.status, 404)
            self.ready(actor, "Order unavailable")
            self.expect(actor.locator(".ou-detail-grid")).to_have_count(0)
            self.expect(actor.locator("#ou-operation-form")).to_have_count(0)
            self.expect(actor.locator("#main")).not_to_contain_text(ref("Foreign"))
            actor.get_by_role("button", name="Back to orders", exact=True).click()
            self.ready(actor, "Orders queue")
        self.assertEqual(selected_writes, [])

        # Scope mismatch and malformed line totals must fail closed and retry
        # the real endpoint. An empty valid snapshot is not a failure.
        pattern = re.compile(r"/api/v1/orders/queue(?:\?.*)?$")
        foreign = fixtures["Foreign"]
        def invalid_scope(route):
            result = route.fetch().json()
            result["items"][0] = foreign
            route.fulfill(json=result)

        def invalid_line(route):
            result = route.fetch().json()
            result["items"][0]["lines"][0]["qty"] += 1
            route.fulfill(json=result)

        for handler in (invalid_scope, invalid_line):
            staff.route(pattern, handler)
            try:
                staff.reload()
                self.expect(staff.locator("#main .workspace-error")).to_be_visible()
                self.expect(staff.locator("#ou-results")).to_have_count(0)
                self.expect(staff.locator("#ou-tracking")).to_have_count(0)
                self.expect(staff.locator("#main")).not_to_contain_text(ref("Foreign"))
            finally:
                staff.unroute(pattern, handler)
            staff.get_by_role("button", name="Retry", exact=True).click()
            self.ready(staff, "Orders queue")
            self.assertEqual(rows(staff, first_page_ids), first_page_ids)

        def empty_orders(route):
            result = route.fetch().json()
            result.update(total=0, count=0, page=1, items=[],
                          counts={status: 0 for status in result["counts"]})
            result["delivery"].update(ready=0, completed_today=0)
            route.fulfill(json=result)
        staff.route(pattern, empty_orders)
        try:
            staff.reload()
            self.ready(staff, "Orders queue")
            self.expect(staff.locator("#ou-results")).to_contain_text("No orders yet.")
            self.assertEqual(rows(staff, set()), set())
            for status in counts:
                self.expect(card(staff, status).locator("strong")).to_have_text("0")
        finally:
            staff.unroute(pattern, empty_orders)

    def test_order_queue_manual_delivery_and_confirmed_handover(self):
        # Real orders in this class's disposable loopback store only. The
        # manual-delivery dashboard must not invent dispatch or carrier data.
        from datetime import datetime, timedelta, timezone
        import json
        manager = self.start_role("manager", 1440)
        farmer = self.start_role("farmer", 390)
        manager_token = manager.evaluate("sessionStorage.getItem('agri_token')")
        farmer_token = farmer.evaluate("sessionStorage.getItem('agri_token')")
        prefix = "Manual delivery QA " + secrets.token_hex(4)
        address = prefix + " synthetic address"

        def call(path, token, data=None):
            headers = {"Authorization": "Bearer " + token}
            if data is None:
                response = manager.request.get(self.url + "/api/v1" + path, headers=headers)
            else:
                response = manager.request.post(
                    self.url + "/api/v1" + path, data=data,
                    headers={**headers, "Idempotency-Key": secrets.token_urlsafe(18)})
            self.assertEqual(response.status, 200, response.text())
            return response.json()

        products = call("/listings", farmer_token)
        scoped = next(x for x in products if x["store_id"] == 1 and x["available"] >= 3)
        neighbor = next(x for x in products if x["store_id"] == 2 and x["available"] >= 1)
        fixtures = {}

        def current(id, token=farmer_token):
            return next(o for o in call("/orders", token) if o["id"] == id)

        def place(label, item, method):
            record = call("/orders", farmer_token, {
                "store_id": item["store_id"], "fulfillment": method,
                "payment_method": "Cash", "contact": prefix + " contact " + label,
                "address": address if method == "Delivery" else "",
                "lines": [{"listing_id": item["id"], "quantity": 1,
                           "expected_unit_price": item["price"]}],
            })
            fixtures[label] = record

            def restore_stock(id=record["id"]):
                latest = current(id)
                if latest["status"] in ("Submitted", "Confirmed", "Ready"):
                    call(f"/orders/{id}/cancel", farmer_token, {"reason": "Synthetic QA cleanup"})
                elif latest["status"] == "Completed":
                    for line in latest["lines"]:
                        remaining = line["qty"] - line["returned"]
                        if remaining:
                            call(f"/orders/{id}/return", manager_token, {
                                "line_id": line["id"], "qty": remaining, "reason": "Synthetic QA cleanup"})
            self.addCleanup(restore_stock)

        place("Ready", scoped, "Delivery")
        place("Completed", scoped, "Delivery")
        place("Pickup", scoped, "Pickup")
        place("Foreign", neighbor, "Delivery")

        def transition(label, action, data):
            record = call(f"/orders/{fixtures[label]['id']}/{action}", manager_token, data)
            fixtures[label] = record

        for label in ("Ready", "Completed", "Pickup"):
            transition(label, "confirm", {})
            transition(label, "prepare", {})
        transition("Completed", "handover", {"notes": prefix + " prior handover"})

        def ref(label):
            return f"ORD-{fixtures[label]['id']:04d}"

        def ids(page, expected):
            self.expect(page.locator("#ou-results")).not_to_have_attribute("aria-busy", "true")
            self.expect(page.locator('#ou-results [data-act^="order:"]')).to_have_count(len(expected))
            for oid in expected:
                self.expect(page.locator(f'#ou-results [data-act="order:{oid}"]')).to_have_count(1)
            return set(page.locator('#ou-results [data-act^="order:"]').evaluate_all(
                "(buttons) => buttons.map(b => Number(b.dataset.act.split(':')[1]))"))

        def queue_controls(page):
            return page.locator('[data-ou-delivery]'), page.locator("#ou-delivery-summary")

        def verify_metrics(page):
            summary = page.locator("#ou-delivery-summary")
            deliveries = [o for o in call("/orders", manager_token) if o["fulfillment"] == "Delivery"]
            pht = timezone(timedelta(hours=8))
            today = datetime.now(pht).date()
            ready_count = sum(o["status"] == "Ready" for o in deliveries)
            completed_count = sum(o["status"] == "Completed" and
                                  datetime.fromisoformat(o["completed_at"]).astimezone(pht).date() == today
                                  for o in deliveries)
            self.expect(summary).to_be_visible()
            for metric, value in (("ready", f"{ready_count:,}"), ("completed-today", f"{completed_count:,}"),
                                  ("transit", "Unavailable"), ("delayed", "Unavailable")):
                self.expect(summary.locator(f'[data-ou-delivery-metric="{metric}"] strong')).to_have_text(value)
            self.expect(summary).to_contain_text("proof of delivery")
            self.expect(summary).to_contain_text("not available")

        self.go(manager, "Orders", 1440)
        self.ready(manager, "Orders queue")
        shortcut, summary = queue_controls(manager)
        self.expect(shortcut).to_have_attribute("aria-pressed", "false")
        self.expect(summary).to_be_hidden()
        filters = manager.locator("#ou-filters")
        filters.get_by_label("Search orders").fill(prefix)
        filters.locator('[name="status"]').select_option("Ready")
        self.assertEqual(ids(manager, {fixtures["Ready"]["id"], fixtures["Pickup"]["id"]}), {fixtures["Ready"]["id"], fixtures["Pickup"]["id"]})
        shortcut.click()
        self.expect(shortcut).to_have_attribute("aria-pressed", "true")
        self.expect(filters.locator('[name="fulfillment"]')).to_have_value("Delivery")
        self.expect(filters.locator('[name="q"]')).to_have_value(prefix)
        self.expect(filters.locator('[name="status"]')).to_have_value("Ready")
        self.assertEqual(ids(manager, {fixtures["Ready"]["id"]}), {fixtures["Ready"]["id"]})
        verify_metrics(manager)
        filters.locator('[name="status"]').select_option("")
        delivery_ids = {fixtures["Ready"]["id"], fixtures["Completed"]["id"]}
        self.assertEqual(ids(manager, delivery_ids), delivery_ids)
        table = manager.locator("#ou-results")
        completed_row = table.locator("tbody tr").filter(has_text=ref("Completed"))
        self.expect(completed_row).to_contain_text("Handover recorded (PHT)")
        self.expect(table).not_to_contain_text(address)
        self.expect(table).not_to_contain_text(prefix + " contact")
        self.expect(table).not_to_contain_text(ref("Foreign"))
        for width in (1024, 768, 390, 1440):
            manager.set_viewport_size({"width": width, "height": 900})
            self.expect(summary).to_be_visible()
            self.no_page_overflow(manager)
        filters.get_by_label("Search orders").fill(prefix + "-unknown")
        self.assertEqual(ids(manager, set()), set())
        verify_metrics(manager)
        filters.locator('[name="from"]').fill("2099-12-31")
        filters.locator('[name="to"]').fill("2000-01-01")
        self.expect(filters.locator("#ou-filter-error")).to_have_text("Start date must not be after end date.")
        self.assertEqual(ids(manager, set()), set())
        for metric in ("ready", "completed-today"):
            self.expect(summary.locator(f'[data-ou-delivery-metric="{metric}"] strong')).to_have_text("Unavailable")
        shortcut.click()
        self.expect(shortcut).to_have_attribute("aria-pressed", "false")
        self.expect(filters.locator('[name="fulfillment"]')).to_have_value("")
        self.expect(filters.locator('[name="q"]')).to_have_value(prefix + "-unknown")
        self.expect(filters.locator('[name="from"]')).to_have_value("2099-12-31")
        self.expect(summary).to_be_hidden()
        filters.get_by_role("button", name="Clear filters", exact=True).click()
        self.expect(filters.locator('[name="from"]')).to_have_value("")
        # The filter itself and the shortcut share one state, not parallel lists.
        filters.locator('[name="fulfillment"]').select_option("Delivery")
        self.expect(shortcut).to_have_attribute("aria-pressed", "true")
        verify_metrics(manager)

        staff = self.start_role("staff", 390)
        staff_token = staff.evaluate("sessionStorage.getItem('agri_token')")
        self.go(staff, "Orders", 390)
        self.ready(staff, "Orders queue")
        staff.locator("#ou-filters").get_by_label("Search orders").fill(prefix)
        staff.locator('[data-ou-delivery]').click()
        self.assertEqual(ids(staff, delivery_ids), delivery_ids)
        verify_metrics(staff)
        self.expect(staff.locator("#ou-results")).not_to_contain_text(ref("Foreign"))
        staff.get_by_role("button", name="View " + ref("Ready"), exact=True).click()
        self.ready(staff, ref("Ready"))
        self.expect(staff.locator("#main")).to_contain_text(address)
        self.expect(staff.locator("#main")).to_contain_text(prefix + " contact Ready")
        self.expect(staff.locator("#main")).to_contain_text("proof of delivery")
        self.expect(staff.locator("#main")).not_to_contain_text("Assign delivery staff")
        staff.get_by_role("button", name="Complete handover", exact=True).click()
        self.ready(staff, "Complete handover")
        form = staff.locator("#ou-operation-form")
        confirm = form.locator('[name="confirm_handover"]')
        self.expect(confirm).to_have_attribute("value", "yes")
        self.expect(confirm).to_have_attribute("required", "")
        self.expect(confirm).not_to_be_checked()
        self.expect(staff.locator("#main")).to_contain_text("proof of delivery")
        self.expect(staff.locator("#main")).to_contain_text("Payment remains independent.")
        notes = prefix + " actual handover"
        form.locator('[name="notes"]').fill(notes)
        ready_id = fixtures["Ready"]["id"]

        def inventory():
            return next(x for x in call("/inventory", manager_token) if x["id"] == scoped["id"])

        before = inventory()
        attempts, first_response = [], []
        pattern = f"**/api/v1/orders/{ready_id}/handover"

        def lose_once(route):
            attempts.append((route.request.headers.get("idempotency-key"), route.request.post_data))
            if len(attempts) == 1:
                first_response.append(route.fetch().status)
                route.abort()
            else:
                route.continue_()

        staff.route(pattern, lose_once)
        try:
            # Bypass native required-input checks via the local test form
            # event. The UI handler must independently refuse unconfirmed issue.
            form.evaluate("(form) => form.dispatchEvent(new Event('submit', {bubbles:true, cancelable:true}))")
            self.expect(form.locator("#ou-operation-error")).to_contain_text("Confirm the manual delivery handover")
            self.assertEqual(attempts, [])
            self.assertEqual(current(ready_id, staff_token)["status"], "Ready")
            self.assertEqual(inventory()["reserved"], before["reserved"])
            self.assertEqual(inventory()["on_hand"], before["on_hand"])

            confirm.check()
            form.locator('button[type="submit"]').click()
            self.ready(staff, ref("Ready"))
            self.expect(staff.locator(".ou-recovery")).to_contain_text("Unconfirmed order request")
            self.assertEqual(first_response, [200])
            self.assertTrue(attempts[0][0])
            self.assertEqual(json.loads(attempts[0][1]), {"notes": notes})
            staff.get_by_role("button", name="Recover complete handover", exact=True).click()
            self.ready(staff, "Recover complete handover")
            self.expect(staff.locator('[name="confirm_handover"]')).to_have_count(0)
            staff.get_by_role("button", name="Retry same request", exact=True).click()
            self.ready(staff, ref("Ready"))
            self.expect(staff.locator(".ou-recovery")).to_have_count(0)
            self.assertEqual(len(attempts), 2)
            self.assertEqual(attempts[0], attempts[1])
        finally:
            staff.unroute(pattern, lose_once)

        completed = current(ready_id, staff_token)
        self.assertEqual(completed["status"], "Completed")
        self.assertEqual(completed["payment_status"], "Unpaid")
        self.assertEqual(completed["notes"], notes)
        self.assertTrue(completed["completed_at"])
        after = inventory()
        self.assertEqual(after["reserved"], before["reserved"] - 1)
        self.assertEqual(after["on_hand"], before["on_hand"] - 1)
        self.expect(staff.locator(".ou-detail-top .pill")).to_have_text("Completed")
        self.expect(staff.locator(".ou-detail-right").get_by_text("Unpaid", exact=True)).to_be_visible()
        self.expect(staff.get_by_role("button", name="Record return", exact=True)).to_have_count(0)
        staff.get_by_role("button", name="Back to orders", exact=True).click()
        self.ready(staff, "Orders queue")
        verify_metrics(staff)
        self.assertEqual(ids(staff, delivery_ids), delivery_ids)
        self.expect(staff.locator("#ou-results tbody tr").filter(has_text=ref("Ready"))).to_contain_text(
            "Handover recorded (PHT)")

        self.go(farmer, "Orders", 390)
        self.ready(farmer, "Order history")
        self.expect(farmer.locator('[data-ou-delivery]')).to_have_count(0)
        self.expect(farmer.locator("#ou-delivery-summary")).to_have_count(0)
        with farmer.expect_response(
            lambda response: urlsplit(response.url).path == "/api/v1/orders/history" and
            parse_qs(urlsplit(response.url).query).get("fulfillment") == ["Delivery"]
        ) as filtered:
            farmer.locator("#ou-filters").locator('[name="fulfillment"]').select_option("Delivery")
        self.assertEqual(filtered.value.status, 200)
        self.expect(farmer.locator("#ou-delivery-summary")).to_have_count(0)
        farmer.get_by_role("button", name="View " + ref("Ready"), exact=True).click()
        self.ready(farmer, ref("Ready"))
        self.expect(farmer.locator(".ou-detail-top .pill")).to_have_text("Completed")
        self.expect(farmer.get_by_role("button", name="Complete handover", exact=True)).to_have_count(0)
        self.expect(farmer.get_by_role("button", name="Record return", exact=True)).to_have_count(0)

    def test_store_order_queue_pagination_and_exact_page_recovery(self):
        # Seed only read-model records in this disposable SQLite fixture.
        # Compare each rendered page to independently sorted store records.
        from datetime import datetime, timedelta, timezone

        manager = self.start_role("manager", 1440)
        token = manager.evaluate("sessionStorage.getItem('agri_token')")
        headers = {"Authorization": "Bearer " + token}
        me = manager.request.get(self.url + "/api/v1/me", headers=headers).json()
        prefix = "QA-QUEUE-" + secrets.token_hex(5)
        stamp = datetime.now(timezone.utc).isoformat()
        ids = []
        priority = ("Submitted", "Confirmed", "Ready", "Completed", "Cancelled")
        with sqlite3.connect(self.fixture_db) as db:
            farmer_id = db.execute("SELECT id FROM users WHERE role='farmer' ORDER BY id LIMIT 1").fetchone()[0]
            store = me["store_id"]
            neighbor = db.execute("SELECT id FROM stores WHERE id<>? ORDER BY id LIMIT 1",
                                  (store,)).fetchone()[0]
            listings = {sid: db.execute("SELECT id FROM listings WHERE store_id=? LIMIT 1",
                                        (sid,)).fetchone()[0] for sid in (store, neighbor)}
            for index in range(15):
                store_id = store if index < 14 else neighbor
                status = priority[index % len(priority)]
                oid = db.execute(
                    "INSERT INTO orders(store_id,farmer_id,status,fulfillment,payment_method,"
                    "payment_status,contact,address,total,created,updated,completed_at,notes) "
                    "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (store_id, farmer_id, status, "Delivery", "Cash",
                     "Paid" if index % 2 else "Unpaid", prefix + " contact",
                     "Synthetic private destination", 20002, stamp, stamp,
                     stamp if status == "Completed" else None, ""),
                ).lastrowid
                ids.append(oid)
                db.execute(
                    "INSERT INTO order_lines(order_id,listing_id,name,sku,unit,qty,price,returned) "
                    "VALUES(?,?,?,?,?,?,?,?)",
                    (oid, listings[store_id], f"{prefix} {index}", f"{prefix}-{index}", "pack", 2, 10001, 0),
                )

        def cleanup():
            with sqlite3.connect(self.fixture_db) as db:
                for oid in ids:
                    db.execute("DELETE FROM order_lines WHERE order_id=?", (oid,))
                    db.execute("DELETE FROM orders WHERE id=?", (oid,))
        self.addCleanup(cleanup)

        response = manager.request.get(self.url + "/api/v1/orders", headers=headers)
        self.assertEqual(response.status, 200)
        actual = response.json()
        fixtures = [o for o in actual if o["id"] in ids]
        expected = sorted(fixtures, key=lambda o: (priority.index(o["status"]), -o["id"]))
        self.assertEqual(len(expected), 14)
        self.assertNotIn(ids[-1], [o["id"] for o in expected])
        reads, writes = [], []
        queue_path = "/api/v1/orders/queue"
        legacy_path = "/api/v1/orders"

        def track(req):
            path = urlsplit(req.url).path
            if path.startswith(legacy_path):
                if req.method == "GET":
                    reads.append((path, parse_qs(urlsplit(req.url).query)))
                else:
                    writes.append((req.method, path))

        def check_global_counts(page):
            for status in priority[:4]:
                n = sum(o["status"] == status for o in actual)
                self.expect(page.locator(f'[data-ou-status="{status}"] strong')).to_have_text(f"{n:,}")
            today = datetime.now(timezone(timedelta(hours=8))).date()
            deliveries = [o for o in actual if o["fulfillment"] == "Delivery"]
            ready = sum(o["status"] == "Ready" for o in deliveries)
            done = sum(o["status"] == "Completed" and
                       datetime.fromisoformat(o["completed_at"]).astimezone(timezone(timedelta(hours=8))).date() == today
                       for o in deliveries)
            for metric, n in (("ready", ready), ("completed-today", done)):
                self.expect(page.locator(f'[data-ou-delivery-metric="{metric}"] strong')).to_have_text(f"{n:,}")

        def visible_ids(page):
            return page.locator('#ou-results button[data-act^="order:"]').evaluate_all(
                "(buttons) => buttons.map(b => Number(b.dataset.act.split(':')[1]))")

        for role, page, width in (("manager", manager, 1440), ("staff", self.start_role("staff", 390), 390)):
            with self.subTest(role=role):
                reads.clear()
                page.on("request", track)
                self.go(page, "Orders", width)
                self.ready(page, "Orders queue")
                page.locator("#ou-filters").get_by_label("Search orders").fill(prefix)
                page.locator("[data-ou-delivery]").click()
                count = page.locator("#ou-results-count")
                table = page.locator("#ou-results")
                pager = page.get_by_role("navigation", name="Order queue pages")
                panel = page.locator("#ou-tracking")
                self.expect(count).to_contain_text("Showing 1–10 of 14 matching orders")
                self.assertEqual(visible_ids(page), [o["id"] for o in expected[:10]])
                self.expect(table).not_to_contain_text(f"ORD-{ids[-1]:04d}")
                self.expect(table).not_to_contain_text("Synthetic private destination")
                self.expect(table).not_to_contain_text(prefix + " contact")
                self.expect(pager.get_by_role("button", name="Previous")).to_be_disabled()
                check_global_counts(page)
                selected = expected[0]["id"]
                page.locator(f'#ou-results [data-ou-track="{selected}"]').click()
                self.expect(panel).to_contain_text(f"ORD-{selected:04d}")

                # A failed page 2 cannot leave old rows or selected track actionable.
                failed = []
                pattern = re.compile(r"/api/v1/orders/queue(?:\?.*)?$")
                def bad_page(route):
                    query = parse_qs(urlsplit(route.request.url).query)
                    if query.get("page") != ["2"]:
                        route.continue_()
                        return
                    failed.append(query)
                    if role == "manager":
                        route.fulfill(status=503, json={"detail": "Synthetic upstream error"})
                    else:
                        payload = route.fetch().json()
                        payload["items"][0]["store_id"] = neighbor
                        route.fulfill(json=payload)
                page.route(pattern, bad_page)
                try:
                    pager.get_by_role("button", name="Next").press("Enter")
                    retry = table.locator("[data-ou-history-retry]")
                    self.expect(retry).to_be_visible()
                    self.expect(table.locator('button[data-act^="order:"]')).to_have_count(0)
                    self.expect(panel.locator('button[data-act^="order:"]')).to_have_count(0)
                    self.expect(panel).not_to_contain_text(f"ORD-{selected:04d}")
                    self.expect(pager).to_have_count(0)
                    for status in priority[:4]:
                        self.expect(page.locator(f'[data-ou-status="{status}"] strong')).to_have_text("—")
                    for metric in ("ready", "completed-today"):
                        self.expect(page.locator(f'[data-ou-delivery-metric="{metric}"] strong')).to_have_text("Unavailable")
                    self.assertEqual(len(failed), 1)
                finally:
                    page.unroute(pattern, bad_page)
                with page.expect_response(lambda r: urlsplit(r.url).path == queue_path) as retry_response:
                    retry.click()
                self.assertEqual(parse_qs(urlsplit(retry_response.value.url).query), failed[0])
                self.assertEqual(retry_response.value.status, 200)
                self.expect(count).to_contain_text("Showing 11–14 of 14 matching orders")
                self.assertEqual(visible_ids(page), [o["id"] for o in expected[10:]])
                self.expect(panel).not_to_contain_text(f"ORD-{selected:04d}")
                self.expect(count).to_be_focused()
                self.expect(pager.get_by_role("button", name="Next")).to_be_disabled()
                check_global_counts(page)

                # Intersecting filters start at page one; summary still covers
                # all orders, even those beyond the first visible page.
                page.locator("#ou-filters [name='status']").select_option("Ready")
                ready_ids = [o["id"] for o in expected if o["status"] == "Ready"]
                self.expect(count).to_contain_text(f"Showing 1–{len(ready_ids)} of {len(ready_ids)} matching orders")
                self.assertEqual(visible_ids(page), ready_ids)
                self.expect(pager).to_have_count(0)
                check_global_counts(page)
                self.assertTrue(all(path == queue_path for path, _ in reads), reads)
                self.assertTrue(any(q.get("page") == ["2"] and q.get("search") == [prefix]
                                    for _, q in reads), reads)
                self.assertTrue(all("store_id" not in q for _, q in reads), reads)
                self.assertEqual(writes, [])
                self.no_page_overflow(page)
                page.remove_listener("request", track)

    def test_purchase_order_list_scoped_metrics_filters_and_recovery(self):
        # The entire browser suite uses a temporary SQLite database and a
        # loopback app. These otherwise independent fixtures are cleaned up.
        prefix = "QA PO " + secrets.token_hex(4)
        today = "2030-07-02"
        yesterday = "2030-07-01"
        tomorrow = "2030-07-03"
        created = "2030-06-28T08:00:00+00:00"
        ids = {}
        with sqlite3.connect(self.fixture_db) as db:
            db.execute("PRAGMA foreign_keys=ON")
            supplier_id = db.execute(
                "INSERT INTO suppliers(store_id,name,contact,lead_days) VALUES(1,?,?,1)",
                (prefix, "Synthetic local test only"),
            ).lastrowid
            foreign_supplier_id = db.execute(
                "INSERT INTO suppliers(store_id,name,contact,lead_days) VALUES(2,?,?,1)",
                (prefix + " foreign", "Synthetic local test only"),
            ).lastrowid
            for name, store_id, supplier, listing, status, eta, accepted in (
                ("Draft", 1, supplier_id, 1, "Draft", yesterday, 0),
                ("Past", 1, supplier_id, 1, "Approved", yesterday, 0),
                ("Due today", 1, supplier_id, 1, "Approved", today, 0),
                ("Future", 1, supplier_id, 1, "Approved", tomorrow, 0),
                ("Partial", 1, supplier_id, 1, "Partial", yesterday, 2),
                ("Rejected only", 1, supplier_id, 1, "Partial", yesterday, 0),
                ("Received", 1, supplier_id, 1, "Received", yesterday, 5),
                ("Foreign", 2, foreign_supplier_id, 7, "Approved", yesterday, 0),
            ):
                po_id = db.execute(
                    "INSERT INTO pos(store_id,supplier_id,listing_id,qty,cost,received,status,eta,created) "
                    "VALUES(?,?,?,?,?,?,?,?,?)",
                    (store_id, supplier, listing, 5, 12345, accepted, status, eta, created),
                ).lastrowid
                ids[name] = po_id
                if status in ("Partial", "Received"):
                    db.execute(
                        "INSERT INTO receipts(po_id,accepted,rejected,lot,expiry,reason,created) "
                        "VALUES(?,?,?,?,?,?,?)",
                        (po_id, accepted, int(name == "Rejected only"), "", "", "Test only", created),
                    )

        def remove_fixtures():
            with sqlite3.connect(self.fixture_db) as db:
                db.execute("PRAGMA foreign_keys=ON")
                for po_id in ids.values():
                    db.execute("DELETE FROM receipts WHERE po_id=?", (po_id,))
                    db.execute("DELETE FROM pos WHERE id=?", (po_id,))
                db.execute("DELETE FROM suppliers WHERE id IN (?,?)", (supplier_id, foreign_supplier_id))
        self.addCleanup(remove_fixtures)

        with sqlite3.connect(self.fixture_db) as db:
            db.row_factory = sqlite3.Row
            scoped = [dict(r) for r in db.execute("SELECT * FROM pos WHERE store_id=1")]
        expected_ids = {r["id"] for r in scoped}
        open_ids = {r["id"] for r in scoped if r["status"] in ("Approved", "Partial")}
        draft_ids = {r["id"] for r in scoped if r["status"] == "Draft"}
        received_ids = {r["id"] for r in scoped if r["status"] == "Received"}
        overdue_ids = {r["id"] for r in scoped if r["id"] in open_ids and r["eta"] < today}

        def rows(page):
            return set(page.locator('#procurementTable [data-act^="po:"]').evaluate_all(
                "(buttons) => buttons.map(b => Number(b.dataset.act.split(':')[1]))"
            ))

        def metric(page, name):
            return page.locator(f'#main [data-act="po-list-filter:{name}"]')

        def row(page, name):
            return page.locator("#procurementTable tbody tr").filter(
                has=page.locator(f'[data-act="po:{ids[name]}"]')
            )

        manager = self.start_role("manager", 1024)
        # 17:00 UTC is the following business day in the Philippines. Freeze
        # browser Date (not server time/timers) to make the date-boundary test
        # deterministic and independent of the runner's own timezone.
        manager.clock.set_fixed_time("2030-07-01T17:00:00Z")
        self.go(manager, "Purchase orders", 1024)
        self.ready(manager, "Purchase orders")
        self.assertEqual(rows(manager), expected_ids)
        for name, count in (("open", len(open_ids)), ("Draft", len(draft_ids)),
                            ("overdue", len(overdue_ids)), ("Received", len(received_ids))):
            self.expect(metric(manager, name).locator("strong")).to_have_text(f"{count:,}")
        self.expect(manager.locator("#procurementTable").get_by_role("columnheader", name="Order date", exact=True)).to_be_visible()
        self.expect(manager.locator("#procurementTable").get_by_role("columnheader", name="Expected delivery", exact=True)).to_be_visible()
        self.expect(manager.locator("#procurementTable").get_by_role("columnheader", name="Ordered cost", exact=True)).to_be_visible()
        self.expect(row(manager, "Past").get_by_role("cell").nth(2)).to_have_text("Jun 28, 2030")
        self.expect(row(manager, "Past").get_by_role("cell").nth(3)).to_have_text(yesterday)
        self.expect(row(manager, "Partial").get_by_role("cell").nth(4)).to_have_text("5")
        self.expect(row(manager, "Partial").get_by_role("cell").nth(5)).to_have_text("2")
        self.expect(row(manager, "Partial").get_by_role("cell").nth(6)).to_have_text("3")
        self.expect(row(manager, "Past")).to_contain_text("617.25")
        self.expect(row(manager, "Past")).to_contain_text("Approved")
        self.expect(row(manager, "Past")).to_contain_text("Overdue")
        self.expect(row(manager, "Partial")).to_contain_text("Partial")
        self.expect(row(manager, "Partial")).to_contain_text("Overdue")
        self.expect(row(manager, "Rejected only")).to_contain_text("Partial")
        self.expect(row(manager, "Rejected only")).to_contain_text("Overdue")
        for name in ("Draft", "Due today", "Future", "Received"):
            self.expect(row(manager, name)).not_to_contain_text("Overdue")
        self.expect(manager.locator("#main")).not_to_contain_text(prefix + " foreign")
        self.expect(manager.locator(f'[data-act="approve:{ids["Draft"]}"]')).to_have_count(1)
        self.expect(manager.locator('[data-act="newpo"]')).to_have_count(1)

        filters = manager.locator("#procurementFilters")
        status = filters.locator('select[name="status"]')
        timing = filters.locator('select[name="timing"]')
        supplier = filters.locator('select[name="supplier"]')
        search = filters.get_by_role("searchbox")
        clear = filters.get_by_role("button", name="Clear filters", exact=True)
        metric(manager, "open").click()
        self.expect(status).to_have_value("open")
        self.expect(metric(manager, "open")).to_have_attribute("aria-pressed", "true")
        self.assertEqual(rows(manager), open_ids)
        metric(manager, "overdue").click()
        self.expect(timing).to_have_value("overdue")
        self.expect(metric(manager, "overdue")).to_have_attribute("aria-pressed", "true")
        self.assertEqual(rows(manager), overdue_ids)
        clear.click()
        self.expect(status).to_have_value("")
        self.expect(timing).to_have_value("")
        self.expect(metric(manager, "overdue")).to_have_attribute("aria-pressed", "false")
        self.assertEqual(rows(manager), expected_ids)
        timing.select_option(value="overdue")
        self.expect(metric(manager, "overdue")).to_have_attribute("aria-pressed", "true")
        self.assertEqual(rows(manager), overdue_ids)
        clear.click()

        # Combine remaining documented filters without resetting them when a
        # summary shortcut is selected, and test reverse select/card syncing.
        supplier.select_option(value=str(supplier_id))
        search.fill(prefix)
        filters.locator('input[name="eta"]').fill(today)
        metric(manager, "open").click()
        self.expect(supplier).to_have_value(str(supplier_id))
        self.expect(search).to_have_value(prefix)
        self.expect(filters.locator('input[name="eta"]')).to_have_value(today)
        self.assertEqual(rows(manager), {ids[n] for n in ("Past", "Due today", "Partial", "Rejected only")})
        status.select_option(value="Received")
        self.expect(metric(manager, "Received")).to_have_attribute("aria-pressed", "true")
        self.expect(metric(manager, "open")).to_have_attribute("aria-pressed", "false")
        self.assertEqual(rows(manager), {ids["Received"]})
        search.fill(prefix + " does not exist")
        self.expect(manager.locator("#procurementTable")).to_contain_text("No matching purchase orders.")
        self.assertEqual(rows(manager), set())
        self.expect(metric(manager, "Received").locator("strong")).to_have_text(f"{len(received_ids):,}")
        clear.click()
        status.select_option(value="Draft")
        self.expect(metric(manager, "Draft")).to_have_attribute("aria-pressed", "true")
        self.assertEqual(rows(manager), draft_ids)
        clear.click()

        for width in (390, 768, 1024, 1440):
            manager.set_viewport_size({"width": width, "height": 900})
            self.no_page_overflow(manager)
        staff = self.start_role("staff", 390)
        staff.clock.set_fixed_time("2030-07-01T17:00:00Z")
        self.go(staff, "Purchase orders", 390)
        self.assertEqual(rows(staff), expected_ids)
        self.expect(staff.locator("#procurementTable").get_by_role("columnheader", name="Ordered cost", exact=True)).to_have_count(0)
        self.expect(staff.locator("#procurementTable")).not_to_contain_text("617.25")
        self.expect(staff.locator('#main [data-act^="approve:"]')).to_have_count(0)
        self.expect(staff.locator('#main [data-act="newpo"]')).to_have_count(0)
        self.expect(staff.locator(f'#main [data-act="receive:{ids["Partial"]}"]')).to_have_count(1)
        metric(staff, "overdue").click()
        self.assertEqual(rows(staff), overdue_ids)
        for width in (390, 768, 1024, 1440):
            staff.set_viewport_size({"width": width, "height": 900})
            self.no_page_overflow(staff)

        # Inject a malformed neighboring-store record in an otherwise real
        # loopback response. It must never become an actionable PO or a false
        # zero count. Retry after removing the interception uses real data.
        staff.set_viewport_size({"width": 390, "height": 900})
        pattern = "**/api/v1/purchase-orders"
        def invalid_scope(route):
            result = route.fetch().json()
            route.fulfill(json=[*result, {**result[0], "id": ids["Foreign"],
                                         "store_id": 2, "supplier": prefix + " foreign response"}])
        staff.route(pattern, invalid_scope)
        try:
            staff.reload()
            self.expect(staff.locator("#main .workspace-error")).to_contain_text("Purchase order data unavailable")
            self.expect(staff.locator("#main")).not_to_contain_text(prefix + " foreign response")
            self.expect(staff.locator("#main")).not_to_contain_text("No purchase orders yet.")
            self.expect(staff.locator('#main [data-act^="po:"]')).to_have_count(0)
            self.expect(staff.locator('#main [data-act^="po-list-filter:"]')).to_have_count(0)
            self.no_page_overflow(staff)
        finally:
            staff.unroute(pattern, invalid_scope)
        staff.get_by_role("button", name="Retry", exact=True).click()
        self.ready(staff, "Purchase orders")
        staff.locator("#procurementFilters").get_by_role("button", name="Clear filters", exact=True).click()
        self.assertEqual(rows(staff), expected_ids)

        def empty_list(route):
            route.fulfill(json=[])
        staff.route(pattern, empty_list)
        try:
            staff.reload()
            self.ready(staff, "Purchase orders")
            self.expect(staff.locator("#procurementTable")).to_contain_text("No purchase orders yet.")
            self.expect(staff.locator("#procurementTable")).not_to_contain_text("No matching purchase orders.")
            self.assertEqual(rows(staff), set())
            for name in ("open", "Draft", "overdue", "Received"):
                self.expect(metric(staff, name).locator("strong")).to_have_text("0")
        finally:
            staff.unroute(pattern, empty_list)

    def test_purchase_order_draft_verified_choices_and_exact_preview(self):
        # All fixtures, including both real draft writes, belong to this
        # suite's isolated loopback SQLite database and are removed afterward.
        prefix = "QA S13 " + secrets.token_hex(4)
        manager = self.start_role("manager", 390)
        headers = {"Authorization": "Bearer " + manager.evaluate("sessionStorage.getItem('agri_token')")}

        def get(path):
            reply = manager.request.get(self.url + "/api/v1" + path, headers=headers)
            self.assertEqual(reply.status, 200)
            return reply.json()

        own = get("/me")["store_id"]
        supplier_ids, listing_ids = {}, {}
        with sqlite3.connect(self.fixture_db) as db:
            db.execute("PRAGMA foreign_keys=ON")
            foreign = db.execute("SELECT id FROM stores WHERE id<>? LIMIT 1", (own,)).fetchone()[0]
            for label, sid, active in (("own active", own, 1), ("own inactive", own, 0),
                                       ("replacement active", own, 1), ("foreign", foreign, 1)):
                supplier_ids[label] = db.execute(
                    "INSERT INTO suppliers(store_id,name,contact,lead_days,active) VALUES(?,?,?,?,?)",
                    (sid, prefix + " " + label + " supplier", "Synthetic local only", 2, active),
                ).lastrowid
                listing_ids[label] = db.execute(
                    "INSERT INTO listings(store_id,sku,name,category,unit,price,on_hand,threshold,active) "
                    "VALUES(?,?,?,?,?,?,?,?,?)",
                    (sid, prefix + " " + label, prefix + " " + label + " product", "Seeds",
                     "QA sack", 27500, 5, 1, active),
                ).lastrowid

        draft_attempts = []

        def remove_fixtures():
            with sqlite3.connect(self.fixture_db) as db:
                db.execute("PRAGMA foreign_keys=ON")
                for key, _ in draft_attempts:
                    db.execute("DELETE FROM idempotency WHERE key=?", (key,))
                for supplier_id in supplier_ids.values():
                    for (po_id,) in db.execute("SELECT id FROM pos WHERE supplier_id=?", (supplier_id,)):
                        db.execute("DELETE FROM audit WHERE entity='PO' AND ref=?", (po_id,))
                        db.execute("DELETE FROM pos WHERE id=?", (po_id,))
                    db.execute("DELETE FROM suppliers WHERE id=?", (supplier_id,))
                for listing_id in listing_ids.values():
                    db.execute("DELETE FROM listings WHERE id=?", (listing_id,))
        self.addCleanup(remove_fixtures)

        suppliers = get("/suppliers")
        inventory = get("/inventory")
        self.assertTrue(all(r["store_id"] == own for r in suppliers + inventory))
        self.assertIn(supplier_ids["own inactive"], {r["id"] for r in suppliers})
        self.assertIn(listing_ids["own inactive"], {r["id"] for r in inventory})
        self.assertNotIn(supplier_ids["foreign"], {r["id"] for r in suppliers})
        self.assertNotIn(listing_ids["foreign"], {r["id"] for r in inventory})
        active_suppliers = {str(r["id"]) for r in suppliers if r["active"] == 1}
        active_listings = {str(r["id"]) for r in inventory if r["active"] == 1}

        def unchanged_stock():
            with sqlite3.connect(self.fixture_db) as db:
                return {
                    "listings": db.execute("SELECT id,on_hand,reserved FROM listings ORDER BY id").fetchall(),
                    "receipts": db.execute("SELECT * FROM receipts ORDER BY id").fetchall(),
                    "movements": db.execute("SELECT * FROM movements ORDER BY id").fetchall(),
                }

        stock_before = unchanged_stock()
        requests = []

        def observe(req):
            path = urlsplit(req.url).path
            if "/api/v1/" in path:
                requests.append((req.method, path))
            if req.method == "POST" and path == "/api/v1/purchase-orders":
                draft_attempts.append((req.headers.get("idempotency-key"), req.post_data))

        manager.on("request", observe)
        main = manager.locator("#main")
        form = main.locator("#procurementDraft")
        preview = main.locator("#procurementDraftPreview")
        supplier_select = form.locator('select[name="supplier_id"]')
        listing_select = form.locator('select[name="listing_id"]')
        retry = main.get_by_role("button", name="Retry draft data", exact=True)
        source_routes = ("/suppliers", "/inventory")

        def assert_valid_choices():
            self.ready(manager, "Create purchase order")
            self.expect(form).to_be_visible()
            self.expect(main.locator(".procurement-draft-error")).to_have_count(0)
            self.assertEqual(set(supplier_select.locator("option").evaluate_all(
                "options => options.map(o => o.value).filter(Boolean)")), active_suppliers)
            self.assertEqual(set(listing_select.locator("option").evaluate_all(
                "options => options.map(o => o.value).filter(Boolean)")), active_listings)
            self.expect(main).not_to_contain_text(prefix + " foreign")
            self.no_page_overflow(manager)

        def open_draft():
            # A direct reload, not merely a re-render of previously cached options.
            manager.goto(self.url + "/#/purchase-order-draft")
            manager.reload()
            self.ready(manager, "Create purchase order")

        self.go(manager, "Purchase orders", 390)
        with manager.expect_response(lambda r: urlsplit(r.url).path == "/api/v1/suppliers"), \
                manager.expect_response(lambda r: urlsplit(r.url).path == "/api/v1/inventory"):
            main.get_by_role("button", name="Create purchase order", exact=True).click()
        assert_valid_choices()
        for width in (360, 768, 1440):
            manager.set_viewport_size({"width": width, "height": 900})
            assert_valid_choices()
        open_draft()
        assert_valid_choices()

        def unavailable(route):
            route.fulfill(status=503, json={"detail": prefix + " private source outage"})

        def invalid_scope(route):
            records = route.fetch().json()
            records[0] = {**records[0], "store_id": foreign, "name": prefix + " foreign payload"}
            route.fulfill(json=records)

        def malformed(route):
            records = route.fetch().json()
            # Boolean true is deliberately invalid for the integer active flag.
            records[0] = {**records[0], "active": True, "name": prefix + " malformed payload"}
            route.fulfill(json=records)

        for endpoint, intercept in (("/suppliers", unavailable), ("/inventory", unavailable),
                                    ("/suppliers", invalid_scope), ("/inventory", malformed)):
            with self.subTest(draft_source=endpoint, variant=intercept.__name__):
                pattern = "**/api/v1" + endpoint
                manager.route(pattern, intercept)
                try:
                    open_draft()
                    self.expect(main.locator(".procurement-draft-error").first).to_be_visible()
                    self.expect(form).to_have_count(0)
                    self.expect(main).not_to_contain_text(prefix + " private source outage")
                    self.expect(main).not_to_contain_text(prefix + " foreign payload")
                    self.expect(main).not_to_contain_text(prefix + " malformed payload")
                    self.expect(main.get_by_role("button", name="Save draft", exact=True)).to_have_count(0)
                    self.expect(retry).to_be_visible()
                    self.assertTrue(all(("GET", "/api/v1" + path) in requests for path in source_routes))
                finally:
                    manager.unroute(pattern, intercept)
                with manager.expect_response(lambda r: urlsplit(r.url).path == "/api/v1/suppliers"), \
                        manager.expect_response(lambda r: urlsplit(r.url).path == "/api/v1/inventory"):
                    retry.click()
                assert_valid_choices()

        # A successful read with no active choices is not an unavailable source.
        def all_inactive(route):
            route.fulfill(json=[{**r, "active": 0} for r in route.fetch().json()])

        for endpoint in source_routes:
            pattern = "**/api/v1" + endpoint
            manager.route(pattern, all_inactive)
            try:
                open_draft()
                self.expect(form).to_have_count(0)
                self.expect(main.locator(".procurement-draft-error")).to_have_count(0)
                self.expect(main).to_contain_text(re.compile(r"active (?:supplier|product|listing)", re.I))
                self.expect(main.get_by_role("button", name="Save draft", exact=True)).to_have_count(0)
            finally:
                manager.unroute(pattern, all_inactive)
            open_draft()
            assert_valid_choices()

        def draft_values(qty, cost, eta):
            supplier_select.select_option(value=str(supplier_ids["own active"]))
            listing_select.select_option(value=str(listing_ids["own active"]))
            form.get_by_label("Expected delivery date").fill(eta)
            form.get_by_label("Ordered quantity").fill(qty)
            form.get_by_label("Unit cost (PHP)").fill(cost)

        draft_values("2147483647", "21474836.47", "2030-07-03")
        self.expect(preview).to_contain_text("QA sack")
        self.expect(preview).to_contain_text("46,116,860,141,324,206.09")
        manager.set_viewport_size({"width": 360, "height": 900})
        self.no_page_overflow(manager)
        form.get_by_label("Unit cost (PHP)").fill("1.001")
        self.expect(preview).not_to_contain_text("46,116,860,141,324,206.09")
        self.expect(preview).not_to_contain_text("NaN")
        self.expect(main.get_by_role("button", name="Save draft", exact=True)).to_be_disabled()
        self.assertFalse(any(method != "GET" for method, _ in requests))
        manager.set_viewport_size({"width": 1024, "height": 900})

        # A listing can retire after the manager sees the verified draft
        # options. Reject the stale selection without inserting a PO/audit or
        # changing inventory, then require a deliberate read-only refresh.
        draft_values("3", "123.45", "2030-07-03")
        self.expect(preview).to_contain_text("370.35")
        save = main.get_by_role("button", name="Save draft", exact=True)
        def creation_rows():
            with sqlite3.connect(self.fixture_db) as db:
                return (db.execute("SELECT * FROM pos ORDER BY id").fetchall(),
                        db.execute("SELECT * FROM audit WHERE entity='PO' ORDER BY id").fetchall())

        before_creation = creation_rows()
        source_count = sum(method == "GET" and path in ("/api/v1/suppliers", "/api/v1/inventory")
                           for method, path in requests)
        with sqlite3.connect(self.fixture_db) as db:
            db.execute("UPDATE listings SET active=0 WHERE id=?", (listing_ids["own active"],))
        with manager.expect_response(lambda r: urlsplit(r.url).path == "/api/v1/purchase-orders"
                                     and r.request.method == "POST") as rejected:
            save.click()
        self.assertEqual(rejected.value.status, 404)
        self.assertEqual(rejected.value.json()["detail"],
                         "Active supplier or product unavailable. Refresh draft data.")
        self.ready(manager, "Create purchase order")
        self.expect(main.locator(".procurement-draft-error")).to_contain_text("Draft selections need refresh")
        self.expect(form).to_have_count(0)
        self.expect(retry).to_be_visible()
        self.expect(save).to_have_count(0)
        self.assertEqual(creation_rows(), before_creation)
        self.assertEqual(unchanged_stock(), stock_before)
        self.assertEqual(sum(method == "GET" and path in ("/api/v1/suppliers", "/api/v1/inventory")
                             for method, path in requests), source_count)
        self.assertEqual(requests.count(("POST", "/api/v1/purchase-orders")), 1)

        with manager.expect_response(lambda r: urlsplit(r.url).path == "/api/v1/suppliers"), \
                manager.expect_response(lambda r: urlsplit(r.url).path == "/api/v1/inventory"):
            retry.click()
        self.ready(manager, "Create purchase order")
        self.expect(form).to_be_visible()
        self.expect(supplier_select).to_have_value(str(supplier_ids["own active"]))
        self.expect(listing_select).to_have_value("")
        self.expect(listing_select.locator(f'option[value="{listing_ids["own active"]}"]')).to_have_count(0)
        self.expect(form.get_by_label("Ordered quantity")).to_have_value("3")
        self.expect(form.get_by_label("Unit cost (PHP)")).to_have_value("123.45")
        self.expect(form.get_by_label("Expected delivery date")).to_have_value("2030-07-03")
        self.expect(save).to_be_disabled()
        self.assertEqual(creation_rows(), before_creation)
        self.assertEqual(requests.count(("POST", "/api/v1/purchase-orders")), 1)
        with sqlite3.connect(self.fixture_db) as db:
            db.execute("UPDATE listings SET active=1 WHERE id=?", (listing_ids["own active"],))
        listing_select.select_option(value=str(listing_ids["replacement active"]))
        self.expect(preview).to_contain_text("370.35")
        self.expect(save).to_be_enabled()

        # Explicit resubmission uses the reverified replacement product and
        # requires both a real mutation and a verified detail GET.
        with manager.expect_response(lambda r: urlsplit(r.url).path == "/api/v1/purchase-orders"
                                     and r.request.method == "POST") as posted:
            save.click()
        self.assertEqual(posted.value.status, 200)
        good_id = posted.value.json()["id"]
        self.ready(manager, f"PO-{good_id:04d}")
        self.expect(main.locator(".procurement-summary .pill")).to_have_text("Draft")
        self.assertIn(("GET", f"/api/v1/purchase-orders/{good_id}"), requests)
        good = get(f"/purchase-orders/{good_id}")
        self.assertEqual((good["qty"], good["cost"], good["eta"], good["status"], good["receipt_history"]),
                         (3, 12345, "2030-07-03", "Draft", []))
        self.assertEqual((good["supplier_id"], good["listing_id"]),
                         (supplier_ids["own active"], listing_ids["replacement active"]))

        # A successful HTTP status with a mismatched acknowledgement is
        # ambiguous: the real database write happened, but the client must not
        # claim success or permit a distinct draft before explicit same-key recovery.
        open_draft()
        draft_values("7", "13.57", "2030-07-04")
        self.expect(preview).to_contain_text("94.99")
        created = []
        before_uncertain = creation_rows()

        def mismatched_ack(route):
            if route.request.method != "POST":
                route.continue_()
                return
            response = route.fetch()
            self.assertEqual(response.status, 200)
            record = response.json()
            created.append(record["id"])
            # Only the first reply is damaged. The retry exercises the same
            # keyed backend contract and returns the original persisted ack.
            if len(created) == 1:
                route.fulfill(response=response, json={**record, "cost": record["cost"] + 1})
            else:
                route.fulfill(response=response)

        pattern = "**/api/v1/purchase-orders"
        manager.route(pattern, mismatched_ack)
        try:
            save.click()
            self.ready(manager, "Purchase orders")
            self.assertEqual(len(created), 1)
            warning = main.locator(".procurement-warning")
            self.expect(warning).to_contain_text("Draft creation not confirmed")
            self.expect(warning).to_contain_text(f"PO-{created[0]:04d}")
            self.expect(main.get_by_role("button", name="Create purchase order", exact=True)).to_have_count(0)
            attempted = get(f"/purchase-orders/{created[0]}")
            self.assertEqual((attempted["qty"], attempted["cost"], attempted["eta"]),
                             (7, 1357, "2030-07-04"))
            after_uncertain = creation_rows()
            self.assertEqual([len(after) - len(before) for before, after in zip(before_uncertain, after_uncertain)],
                             [1, 1], "one real PO and one audit event")
            # Ordinary list refresh cannot replay the pending submission.
            main.get_by_role("button", name="Refresh", exact=True).click()
            self.ready(manager, "Purchase orders")
            self.expect(warning).to_be_visible()
            self.assertEqual(len(created), 1)
            self.assertEqual(creation_rows(), after_uncertain)
            main.get_by_role("button", name="Retry original draft", exact=True).click()
            self.ready(manager, f"PO-{created[0]:04d}")
            self.assertEqual(created, [created[0], created[0]])
            self.expect(main.locator(".procurement-summary .pill")).to_have_text("Draft")
            self.assertEqual(creation_rows(), after_uncertain)
            self.assertIn(("GET", f"/api/v1/purchase-orders/{created[0]}"), requests)
            self.go(manager, "Purchase orders", 1024)
            self.expect(warning).to_have_count(0)
            self.expect(main.get_by_role("button", name="Create purchase order", exact=True)).to_be_visible()
        finally:
            manager.unroute(pattern, mismatched_ack)

        self.assertEqual([(method, path) for method, path in requests if method != "GET"],
                         [("POST", "/api/v1/purchase-orders")] * 4)
        self.assertTrue(all(key for key, _ in draft_attempts))
        self.assertEqual(len(draft_attempts), 4)
        self.assertEqual(len({key for key, _ in draft_attempts}), 3)
        self.assertEqual(draft_attempts[2], draft_attempts[3])
        self.assertEqual(unchanged_stock(), stock_before)

        # The manager-only draft route is not an entry point for other roles.
        for role in ("staff", "farmer", "admin"):
            page = self.start_role(role, 390)
            reads = []
            page.on("request", lambda req: reads.append((req.method, urlsplit(req.url).path))
                    if "/api/v1/" in req.url else None)
            page.goto(self.url + "/#/purchase-order-draft")
            page.reload()
            self.ready(page)
            self.expect(page.locator("#procurementDraft")).to_have_count(0)
            self.expect(page.get_by_role("button", name="Save draft", exact=True)).to_have_count(0)
            # Background dashboard reads depend on the role; no direct draft
            # form or mutation must be reachable.
            self.assertFalse(any(method != "GET" for method, _ in reads))

    def test_purchase_order_detail_verified_history_roles_and_recovery(self):
        # Independent synthetic records are seeded only into this suite's
        # disposable loopback database. Actual API detail responses (including
        # a genuine legacy reconciliation mismatch) drive the acceptance checks.
        prefix = "QA PO detail " + secrets.token_hex(4)
        timestamp = "2030-06-28T08:00:00+00:00"
        eta = "2030-07-02"
        ids = {}
        supplier_ids, listing_ids = {}, {}
        with sqlite3.connect(self.fixture_db) as db:
            db.execute("PRAGMA foreign_keys=ON")
            for sid in (1, 2):
                suffix = " own" if sid == 1 else " foreign"
                supplier_ids[sid] = db.execute(
                    "INSERT INTO suppliers(store_id,name,contact,lead_days) VALUES(?,?,?,?)",
                    (sid, prefix + suffix + " supplier", "Synthetic local test only", 1),
                ).lastrowid
                listing_ids[sid] = db.execute(
                    "INSERT INTO listings(store_id,sku,name,category,unit,price,on_hand,threshold) "
                    "VALUES(?,?,?,?,?,?,?,?)",
                    (sid, prefix + suffix, prefix + suffix + " product", "Seeds", "QA bag", 17500, 0, 2),
                ).lastrowid
            for name, sid, status, ordered, accepted, entries in (
                ("Partial", 1, "Partial", 10, 5, [(2, 1), (3, 0)]),
                ("Unreconciled", 1, "Partial", 10, 3, [(2, 1)]),
                ("Empty draft", 1, "Draft", 10, 0, []),
                ("Foreign", 2, "Partial", 10, 1, [(1, 0)]),
            ):
                po_id = db.execute(
                    "INSERT INTO pos(store_id,supplier_id,listing_id,qty,cost,received,status,eta,created) "
                    "VALUES(?,?,?,?,?,?,?,?,?)",
                    (sid, supplier_ids[sid], listing_ids[sid], ordered, 12345,
                     accepted, status, eta, timestamp),
                ).lastrowid
                ids[name] = po_id
                for i, (a, r) in enumerate(entries):
                    note = prefix + " " + name + " receipt " + str(i + 1)
                    lot = "QA LOT " + name + " " + str(i + 1)
                    rid = db.execute(
                        "INSERT INTO receipts(po_id,accepted,rejected,lot,expiry,reason,created) "
                        "VALUES(?,?,?,?,?,?,?)",
                        (po_id, a, r, lot, eta, note, timestamp),
                    ).lastrowid
                    # Stock movements reflect actual accepted receipts, not the
                    # deliberately mismatched historical PO counter.
                    if a:
                        db.execute("UPDATE listings SET on_hand=on_hand+? WHERE id=?", (a, listing_ids[sid]))
                        db.execute(
                            "INSERT INTO movements(listing_id,delta,kind,source,actor,reason,created) "
                            "VALUES(?,?,?,?,?,?,?)",
                            (listing_ids[sid], a, "Receipt", f"REC-{rid}", "QA", note, timestamp),
                        )

        def remove_fixtures():
            with sqlite3.connect(self.fixture_db) as db:
                db.execute("PRAGMA foreign_keys=ON")
                for po_id in ids.values():
                    db.execute("DELETE FROM receipts WHERE po_id=?", (po_id,))
                    db.execute("DELETE FROM pos WHERE id=?", (po_id,))
                for listing_id in listing_ids.values():
                    db.execute("DELETE FROM movements WHERE listing_id=?", (listing_id,))
                    db.execute("DELETE FROM listings WHERE id=?", (listing_id,))
                for supplier_id in supplier_ids.values():
                    db.execute("DELETE FROM suppliers WHERE id=?", (supplier_id,))
        self.addCleanup(remove_fixtures)

        tables = ("stores", "users", "listings", "suppliers", "pos", "receipts",
                  "orders", "order_lines", "movements", "audit", "notifications", "idempotency")

        def business_snapshot():
            with sqlite3.connect(self.fixture_db) as db:
                return {table: db.execute(f"SELECT * FROM {table} ORDER BY rowid").fetchall()
                        for table in tables}

        before = business_snapshot()
        requests = []

        def track(p):
            p.on("request", lambda req: requests.append((req.method, urlsplit(req.url).path))
                 if "/api/v1/" in req.url else None)

        def main(p):
            return p.locator("#main")

        def api_detail(p, po_id):
            token = p.evaluate("sessionStorage.getItem('agri_token')")
            return p.request.get(self.url + f"/api/v1/purchase-orders/{po_id}",
                                 headers={"Authorization": "Bearer " + token})

        def po_ref(po_id):
            return f"PO-{po_id:04d}"

        def open_detail(p, po_id):
            p.goto(self.url + f"/#/purchase-order-detail/{po_id}")
            p.reload()
            self.ready(p, po_ref(po_id))

        def detail_button(p, label):
            return main(p).get_by_role("button", name=label, exact=True)

        def check_valid(p, actual, role):
            self.ready(p, po_ref(actual["id"]))
            summary = main(p).locator(".procurement-summary")
            history = main(p).locator(".procurement-history")
            self.expect(summary).to_be_visible()
            self.expect(history).to_be_visible()
            self.expect(main(p).locator(".procurement-detail-error")).to_have_count(0)
            self.expect(summary).to_contain_text(actual["supplier"])
            self.expect(summary).to_contain_text(actual["product"])
            self.expect(summary).to_contain_text(actual["sku"])
            self.expect(summary.locator(".pill")).to_have_text(actual["status"])
            for label, value in (("Ordered", actual["qty"]), ("Accepted", actual["received"]),
                                 ("Outstanding", actual["outstanding"]),
                                 ("Rejected attempts", actual["rejected_total"])):
                item = summary.locator(".procurement-facts > div").filter(
                    has=p.get_by_text(label, exact=True))
                self.expect(item.locator("dd")).to_have_text(str(value))
            if role == "manager":
                self.expect(summary).to_contain_text("Unit cost")
                self.expect(summary).to_contain_text("123.45")
                self.expect(summary).to_contain_text("1,234.50")
            else:
                self.expect(summary).not_to_contain_text(re.compile("Unit cost|Ordered cost|123\\.45|1,234\\.50"))
                self.expect(detail_button(p, "Approve")).to_have_count(0)
            state_label = "Reconciled" if actual["history_reconciled"] else "Unreconciled"
            self.expect(history.get_by_text(state_label, exact=True)).to_be_visible()
            self.expect(history.get_by_text(f"{len(actual['receipt_history'])} receipts", exact=True)).to_be_visible()
            if actual["receipt_history"]:
                self.expect(history.get_by_role("columnheader", name="Posted (PHT)", exact=True)).to_be_visible()
            rows = history.locator("tbody tr")
            self.expect(rows).to_have_count(len(actual["receipt_history"]))
            for i, entry in enumerate(actual["receipt_history"]):
                cells = rows.nth(i).get_by_role("cell")
                self.expect(cells.nth(0)).to_have_text("REC-" + str(entry["id"]))
                self.expect(cells.nth(2)).to_have_text(str(entry["accepted"]))
                self.expect(cells.nth(3)).to_have_text(str(entry["rejected"]))
                self.expect(rows.nth(i)).to_contain_text(entry["lot"])
                self.expect(rows.nth(i)).to_contain_text(entry["reason"])
                self.expect(rows.nth(i)).to_contain_text(entry["expiry"])
            self.expect(detail_button(p, "Refresh detail")).to_be_visible()
            self.expect(detail_button(p, "View stock ledger")).to_be_visible()
            self.expect(main(p)).not_to_contain_text(prefix + " foreign")
            if not actual["history_reconciled"]:
                self.expect(main(p)).to_contain_text(re.compile("does not reconcile", re.I))
                self.expect(main(p).locator('[data-act^="receive:"], [data-act^="approve:"]')).to_have_count(0)
            elif actual["status"] == "Partial":
                self.expect(detail_button(p, "Receive")).to_be_visible()
            elif actual["status"] == "Draft" and role == "manager":
                self.expect(detail_button(p, "Approve")).to_be_visible()
            self.no_page_overflow(p)

        def check_invalid(p):
            error = main(p).locator(".procurement-detail-error")
            self.expect(error).to_contain_text("Purchase order unavailable")
            self.expect(main(p).locator(".procurement-summary, .procurement-history")).to_have_count(0)
            self.expect(main(p).locator('[data-act^="receive:"], [data-act^="approve:"], '
                                        '[data-act^="ledger:"]')).to_have_count(0)
            self.expect(main(p)).not_to_contain_text(prefix + " foreign")
            self.expect(main(p)).not_to_contain_text(prefix + " own supplier")
            self.expect(main(p)).not_to_contain_text("S14 synthetic outage")
            self.expect(detail_button(p, "Retry detail")).to_be_visible()
            self.no_page_overflow(p)

        manager = self.start_role("manager", 390)
        track(manager)
        good = api_detail(manager, ids["Partial"])
        self.assertEqual(good.status, 200)
        actual = good.json()
        self.assertTrue(actual["history_reconciled"])
        self.assertEqual(len(actual["receipt_history"]), 2)
        self.assertEqual(actual["cost"], 12345)
        self.go(manager, "Purchase orders", 390)
        main(manager).get_by_role("button", name="View " + po_ref(ids["Partial"]), exact=True).click()
        check_valid(manager, actual, "manager")
        for width in (360, 390, 768, 1440):
            manager.set_viewport_size({"width": width, "height": 900})
            check_valid(manager, actual, "manager")
        manager.reload()
        check_valid(manager, actual, "manager")

        def identity_response(response):
            return urlsplit(response.url).path == f"/api/v1/purchase-orders/{ids['Partial']}"

        with manager.expect_response(identity_response) as refreshed:
            detail_button(manager, "Refresh detail").click()
        self.assertEqual(refreshed.value.status, 200)
        check_valid(manager, actual, "manager")

        # Every invalid response must replace the preceding valid view. Error
        # text is generic, never a foreign record or fabricated empty history.
        def unavailable(route):
            route.fulfill(status=503, json={"detail": "S14 synthetic outage"})

        def bad_field(changes):
            def corrupt(route):
                reply = route.fetch().json()
                route.fulfill(json={**reply, **changes})
            return corrupt

        def duplicate_receipt(route):
            reply = route.fetch().json()
            reply["receipt_history"].append(reply["receipt_history"][0])
            route.fulfill(json=reply)

        def bad_receipt(route):
            reply = route.fetch().json()
            reply["receipt_history"][0]["created"] = "not a UTC timestamp"
            route.fulfill(json=reply)

        pattern = f"**/api/v1/purchase-orders/{ids['Partial']}"
        failures = (("503", unavailable),
                    ("wrong record", bad_field({"id": ids["Unreconciled"]})),
                    ("foreign scope", bad_field({"store_id": 2, "supplier": prefix + " foreign response"})),
                    ("wrong outstanding", bad_field({"outstanding": 0})),
                    ("wrong rejected total", bad_field({"rejected_total": 999})),
                    ("invalid reconciliation flag", bad_field({"history_reconciled": False})),
                    ("duplicate receipt", duplicate_receipt),
                    ("invalid timestamp", bad_receipt))
        for name, intercept in failures:
            with self.subTest(detail_failure=name):
                manager.route(pattern, intercept)
                try:
                    detail_button(manager, "Refresh detail").click()
                    check_invalid(manager)
                finally:
                    manager.unroute(pattern, intercept)
                with manager.expect_response(identity_response) as recovered:
                    detail_button(manager, "Retry detail").click()
                self.assertEqual(recovered.value.status, 200)
                check_valid(manager, actual, "manager")
                self.expect(main(manager)).to_be_focused()

        # Valid but unreconciled historical records must stay visible. No
        # approval or receive form is offered until a reconciled detail exists.
        mismatch = api_detail(manager, ids["Unreconciled"]).json()
        self.assertFalse(mismatch["history_reconciled"])
        open_detail(manager, ids["Unreconciled"])
        check_valid(manager, mismatch, "manager")
        draft = api_detail(manager, ids["Empty draft"]).json()
        open_detail(manager, ids["Empty draft"])
        check_valid(manager, draft, "manager")
        self.expect(main(manager).locator(".procurement-history")).to_contain_text("No recorded receipts.")

        staff = self.start_role("staff", 360)
        track(staff)
        staff_actual = api_detail(staff, ids["Partial"]).json()
        self.assertNotIn("cost", staff_actual)
        open_detail(staff, ids["Partial"])
        check_valid(staff, staff_actual, "staff")
        staff.route(pattern, bad_field({"cost": 12345}))
        try:
            detail_button(staff, "Refresh detail").click()
            check_invalid(staff)
            self.expect(main(staff)).not_to_contain_text("123.45")
        finally:
            staff.unroute(pattern)
        detail_button(staff, "Retry detail").click()
        check_valid(staff, staff_actual, "staff")
        staff.get_by_role("button", name="Receive", exact=True).click()
        self.ready(staff, "Receive goods · " + po_ref(ids["Partial"]))
        self.expect(staff.locator("#procurementReceipt")).to_be_visible()
        self.expect(main(staff)).not_to_contain_text("Unit cost")
        staff.get_by_role("button", name="Back to purchase order", exact=True).first.click()
        check_valid(staff, staff_actual, "staff")

        detail_button(staff, "View stock ledger").click()
        self.ready(staff, prefix + " own product")
        for entry in staff_actual["receipt_history"]:
            self.expect(main(staff).locator("tbody tr").filter(
                has_text="REC-" + str(entry["id"]))).to_have_count(1)

        # The actual unauthorized endpoint must deny access to the other
        # store's PO, even if its numeric identifier is known.
        self.assertEqual(api_detail(staff, ids["Foreign"]).status, 404)
        staff.goto(self.url + f"/#/purchase-order-detail/{ids['Foreign']}")
        staff.reload()
        check_invalid(staff)

        self.assertTrue(any("/api/v1/purchase-orders/" in path for _, path in requests))
        self.assertEqual([(method, path) for method, path in requests if method != "GET"], [])
        self.assertEqual(business_snapshot(), before)


    def test_supplier_directory_scoped_purchase_context_and_recovery(self):
        # Real store-scoped suppliers and related POs in the suite's
        # disposable database, never against a remote service.
        prefix = "QA supplier list " + secrets.token_hex(4)
        today, yesterday, tomorrow = "2030-07-02", "2030-07-01", "2030-07-03"
        created = "2030-06-28T08:00:00+00:00"
        supplier_ids, po_ids = {}, []
        with sqlite3.connect(self.fixture_db) as db:
            db.execute("PRAGMA foreign_keys=ON")
            for name, store, active, lead in (
                ("Active", 1, 1, 3), ("Inactive", 1, 0, 6),
                ("Foreign", 2, 1, 2),
            ):
                supplier_ids[name] = db.execute(
                    "INSERT INTO suppliers(store_id,name,contact,lead_days,active) VALUES(?,?,?,?,?)",
                    (store, prefix + " " + name, "Desk " + prefix + " " + name, lead, active),
                ).lastrowid
            for name, store, listing, status, eta, accepted in (
                ("Active", 1, 1, "Draft", yesterday, 0),
                ("Active", 1, 1, "Approved", yesterday, 0),
                ("Active", 1, 1, "Approved", today, 0),
                ("Active", 1, 1, "Approved", tomorrow, 0),
                ("Active", 1, 1, "Partial", yesterday, 0),
                ("Active", 1, 1, "Received", yesterday, 5),
                ("Inactive", 1, 1, "Partial", yesterday, 2),
                ("Foreign", 2, 7, "Approved", yesterday, 0),
            ):
                po_id = db.execute(
                    "INSERT INTO pos(store_id,supplier_id,listing_id,qty,cost,received,status,eta,created) "
                    "VALUES(?,?,?,?,?,?,?,?,?)",
                    (store, supplier_ids[name], listing, 5, 12345, accepted, status, eta, created),
                ).lastrowid
                po_ids.append(po_id)
                if status in ("Partial", "Received"):
                    db.execute(
                        "INSERT INTO receipts(po_id,accepted,rejected,lot,expiry,reason,created) "
                        "VALUES(?,?,?,?,?,?,?)",
                        (po_id, accepted, int(accepted == 0), "", "", "QA test", created),
                    )

        def remove_fixtures():
            with sqlite3.connect(self.fixture_db) as db:
                db.execute("PRAGMA foreign_keys=ON")
                for po_id in po_ids:
                    db.execute("DELETE FROM receipts WHERE po_id=?", (po_id,))
                    db.execute("DELETE FROM pos WHERE id=?", (po_id,))
                for supplier_id in supplier_ids.values():
                    db.execute("DELETE FROM suppliers WHERE id=?", (supplier_id,))
        self.addCleanup(remove_fixtures)

        # Derive expected counts from the entire scoped fixture, including
        # ordinary seed rows, rather than assuming the store has only QA rows.
        with sqlite3.connect(self.fixture_db) as db:
            db.row_factory = sqlite3.Row
            suppliers = [dict(r) for r in db.execute("SELECT * FROM suppliers WHERE store_id=1")]
            orders = [dict(r) for r in db.execute("SELECT * FROM pos WHERE store_id=1")]
            foreign_supplier = dict(db.execute("SELECT * FROM suppliers WHERE id=?",
                                              (supplier_ids["Foreign"],)).fetchone())
            foreign_po = dict(db.execute(
                "SELECT p.*,l.name AS product,l.sku,s.name AS supplier FROM pos p "
                "JOIN listings l ON l.id=p.listing_id JOIN suppliers s ON s.id=p.supplier_id WHERE p.id=?",
                (po_ids[-1],)).fetchone())
        scoped_ids = {r["id"] for r in suppliers}
        active_ids = {r["id"] for r in suppliers if r["active"] == 1}
        open_orders = [r for r in orders if r["status"] in ("Approved", "Partial")]
        delayed = [r for r in open_orders if r["received"] < r["qty"] and r["eta"] < today]

        manager = self.start_role("manager", 1024)
        # UTC is still yesterday, but the business date is already July 2
        # in Manila. Orders due July 2 are therefore never delayed.
        manager.clock.set_fixed_time("2030-07-01T17:00:00Z")
        self.go(manager, "Suppliers", 1024)
        self.ready(manager, "Suppliers")
        directory = manager.locator('[data-mg-table="suppliers"]')

        def metric(name):
            return manager.locator(".mg-supplier-overview .mg-stat").filter(
                has=manager.get_by_text(re.compile("^" + re.escape(name) + "$", re.I), exact=True)
            ).locator("strong")

        def row_ids():
            return set(directory.locator('[data-act^="mg-supplier:"]').evaluate_all(
                "(buttons) => buttons.map(b => Number(b.dataset.act.split(':')[1]))"
            ))

        def row(name):
            return directory.locator("tbody tr").filter(
                has=manager.locator(f'[data-act="mg-supplier:{supplier_ids[name]}"]')
            )

        def assert_purchase_unavailable():
            self.ready(manager, "Suppliers")
            self.expect(metric("Active suppliers")).to_have_text(f"{len(active_ids):,}")
            self.expect(metric("Open purchase orders")).to_have_text("Unavailable")
            self.expect(metric("Delayed orders")).to_have_text("Unavailable")
            self.expect(metric("On-time delivery")).to_have_text("Unavailable")
            self.expect(row("Active").get_by_role("cell").nth(3)).to_have_text("Unavailable")
            self.expect(row("Active").get_by_role("cell").nth(4)).to_have_text("Unavailable")
            self.expect(row("Inactive").get_by_role("cell").nth(3)).to_have_text("Unavailable")
            self.expect(row("Inactive").get_by_role("cell").nth(4)).to_have_text("Unavailable")
            self.assertEqual(row_ids(), scoped_ids)
            self.expect(manager.get_by_role("button", name="Add supplier", exact=True)).to_be_visible()
            self.expect(manager.get_by_role("button", name="Retry purchase data", exact=True)).to_be_visible()
            self.expect(manager.locator("#main")).not_to_contain_text(prefix + " Foreign")

        self.assertEqual(row_ids(), scoped_ids)
        self.expect(manager.locator(".mg-supplier-overview .mg-stat")).to_have_count(4)
        self.expect(metric("Active suppliers")).to_have_text(f"{len(active_ids):,}")
        self.expect(metric("Open purchase orders")).to_have_text(f"{len(open_orders):,}")
        self.expect(metric("Delayed orders")).to_have_text(f"{len(delayed):,}")
        self.expect(metric("On-time delivery")).to_have_text("Unavailable")
        self.expect(directory.get_by_role("columnheader")).to_have_text(
            ["Supplier", "Contact", "Lead time", "Open POs", "Overdue POs", "Status", "Action"]
        )
        self.expect(row("Active").get_by_role("cell").nth(1)).to_have_text("Desk " + prefix + " Active")
        self.expect(row("Active").get_by_role("cell").nth(2)).to_have_text("3 days")
        self.expect(row("Active").get_by_role("cell").nth(3)).to_have_text("4")
        self.expect(row("Active").get_by_role("cell").nth(4)).to_have_text("2")
        self.expect(row("Inactive").get_by_role("cell").nth(3)).to_have_text("1")
        self.expect(row("Inactive").get_by_role("cell").nth(4)).to_have_text("1")
        self.expect(row("Inactive").get_by_role("cell").nth(5)).to_have_text("Inactive")
        self.expect(manager.locator("#main")).not_to_contain_text(prefix + " Foreign")

        filters = manager.locator('[data-mg-filter="suppliers"]')
        search = filters.get_by_role("searchbox")
        status = filters.locator('select[name="status"]')
        search.fill(prefix)
        self.assertEqual(row_ids(), {supplier_ids["Active"], supplier_ids["Inactive"]})
        status.select_option(value="0")
        self.assertEqual(row_ids(), {supplier_ids["Inactive"]})
        status.select_option(value="1")
        self.assertEqual(row_ids(), {supplier_ids["Active"]})
        search.fill("Desk " + prefix + " Active")
        self.assertEqual(row_ids(), {supplier_ids["Active"]})
        search.fill(prefix + " unknown")
        self.expect(directory).to_contain_text("No matching suppliers.")
        self.expect(directory).not_to_contain_text("No suppliers yet.")
        self.assertEqual(row_ids(), set())
        self.expect(metric("Open purchase orders")).to_have_text(f"{len(open_orders):,}")
        filters.get_by_role("button", name="Clear filters", exact=True).click()
        self.expect(status).to_have_value("")
        self.expect(search).to_have_value("")
        self.assertEqual(row_ids(), scoped_ids)
        for width in (390, 768, 1024, 1440):
            manager.set_viewport_size({"width": width, "height": 900})
            self.no_page_overflow(manager)

        manager.get_by_role("button", name="Details for " + prefix + " Active", exact=True).click()
        self.ready(manager, prefix + " Active")
        self.expect(manager.locator(".mg-details")).to_contain_text("Desk " + prefix + " Active")
        self.expect(manager.get_by_role("button", name="Edit supplier", exact=True)).to_be_visible()
        self.go(manager, "Suppliers", 1440)
        manager.get_by_role("button", name="Add supplier", exact=True).click()
        self.ready(manager, "New supplier")
        self.expect(manager.get_by_label("Supplier name")).to_be_visible()
        self.go(manager, "Suppliers", 1440)

        # Independent purchase-data outage preserves the directory and its
        # maintenance actions, with no misleading zeros or stale counts.
        purchase_pattern = "**/api/v1/purchase-orders"
        def unavailable_purchase(route):
            route.fulfill(status=503, json={"detail": "Synthetic purchase outage"})
        manager.route(purchase_pattern, unavailable_purchase)
        try:
            manager.reload()
            assert_purchase_unavailable()
            manager.get_by_role("button", name="Details for " + prefix + " Active", exact=True).click()
            self.ready(manager, prefix + " Active")
            self.expect(manager.locator(".mg-details")).to_contain_text("Desk " + prefix + " Active")
            self.expect(manager.get_by_role("button", name="Edit supplier", exact=True)).to_be_visible()
            self.expect(manager.get_by_role("button", name="Retry purchase data", exact=True)).to_be_visible()
            self.expect(manager.locator('#main [data-act^="po:"]')).to_have_count(0)
            self.go(manager, "Suppliers", 1440)
            assert_purchase_unavailable()
        finally:
            manager.unroute(purchase_pattern, unavailable_purchase)
        manager.get_by_role("button", name="Retry purchase data", exact=True).click()
        self.ready(manager, "Suppliers")
        self.expect(metric("Open purchase orders")).to_have_text(f"{len(open_orders):,}")
        self.expect(row("Active").get_by_role("cell").nth(4)).to_have_text("2")

        # Inject a foreign order from the same disposable test database.
        # The valid API supplier rows remain, but the purchase snapshot is
        # rejected as a whole (rather than counted or exposed).
        def foreign_purchase(route):
            route.fulfill(json=[*route.fetch().json(), foreign_po])
        manager.route(purchase_pattern, foreign_purchase)
        manager.set_viewport_size({"width": 390, "height": 900})
        try:
            manager.reload()
            assert_purchase_unavailable()
        finally:
            manager.unroute(purchase_pattern, foreign_purchase)
        manager.get_by_role("button", name="Retry purchase data", exact=True).click()
        self.ready(manager, "Suppliers")
        self.expect(metric("Delayed orders")).to_have_text(f"{len(delayed):,}")

        supplier_pattern = "**/api/v1/suppliers"
        def foreign_directory(route):
            route.fulfill(json=[*route.fetch().json(), foreign_supplier])
        manager.route(supplier_pattern, foreign_directory)
        try:
            manager.reload()
            self.expect(manager.locator("#main .workspace-error")).to_contain_text("Supplier data unavailable")
            self.expect(manager.locator("#main")).not_to_contain_text(prefix + " Foreign")
            self.expect(manager.locator("#main")).not_to_contain_text(prefix + " Active")
            self.expect(manager.locator("#main")).not_to_contain_text("No suppliers yet.")
            self.expect(manager.locator('#main [data-act^="mg-supplier:"]')).to_have_count(0)
            self.expect(manager.locator(".mg-supplier-overview")).to_have_count(0)
            self.no_page_overflow(manager)
        finally:
            manager.unroute(supplier_pattern, foreign_directory)
        manager.get_by_role("button", name="Retry", exact=True).click()
        self.ready(manager, "Suppliers")
        self.assertEqual(row_ids(), scoped_ids)

        # Legitimately empty snapshots are distinguishable from a failed
        # request, and are intentionally injected only into the browser test.
        def empty(route):
            route.fulfill(json=[])
        manager.route(supplier_pattern, empty)
        manager.route(purchase_pattern, empty)
        try:
            manager.reload()
            self.ready(manager, "Suppliers")
            self.expect(directory).to_contain_text("No suppliers yet.")
            self.expect(directory).not_to_contain_text("No matching suppliers.")
            self.assertEqual(row_ids(), set())
            self.expect(metric("Active suppliers")).to_have_text("0")
            self.expect(metric("Open purchase orders")).to_have_text("0")
            self.expect(metric("Delayed orders")).to_have_text("0")
            self.expect(metric("On-time delivery")).to_have_text("Unavailable")
        finally:
            manager.unroute(supplier_pattern, empty)
            manager.unroute(purchase_pattern, empty)

        staff = self.start_role("staff", 390)
        self.expect(staff.locator('#sidebar [data-act="nav:Suppliers"]')).to_have_count(0)
        staff.goto(self.url + f"#/supplier-detail/{supplier_ids['Active']}")
        staff.reload()
        self.ready(staff)
        self.expect(staff.locator("#main")).not_to_contain_text("Desk " + prefix + " Active")
        self.expect(staff.get_by_role("button", name="Add supplier", exact=True)).to_have_count(0)
        self.expect(staff.get_by_role("button", name="Edit supplier", exact=True)).to_have_count(0)

    def test_manager_procurement_and_staff_receipt_recovery(self):
        manager = self.start_role("manager", 1024)
        self.go(manager, "Suppliers", 1024)
        manager.get_by_role("button", name="Add supplier", exact=True).click()
        self.ready(manager, "New supplier")
        manager.get_by_label("Supplier name").fill("QA synthetic supplier")
        manager.get_by_label("Contact details").fill("QA receiving desk")
        manager.get_by_label("Lead time (days)").fill("3")
        manager.get_by_role("button", name="Create supplier", exact=True).click()
        self.ready(manager, "QA synthetic supplier")

        self.go(manager, "Purchase orders", 1024)
        manager.get_by_role("button", name="Create purchase order", exact=True).click()
        self.ready(manager, "Create purchase order")
        manager.locator('#procurementDraft select[name="supplier_id"]').select_option(label="QA synthetic supplier")
        manager.locator('#procurementDraft select[name="listing_id"]').select_option(value="4")
        manager.get_by_label("Expected delivery date").fill("2027-01-10")
        manager.get_by_label("Ordered quantity").fill("4")
        manager.get_by_label("Unit cost (PHP)").fill("75")
        self.expect(manager.locator("#procurementDraftPreview")).to_contain_text("300")

        # Lose a real successful keyed draft response. Recovery is explicit,
        # and both attempts must be byte-identical with one persisted PO/audit.
        draft_pattern = "**/api/v1/purchase-orders"
        draft_response, draft_attempts = [], []
        def lose_draft(route):
            if route.request.method != "POST":
                route.continue_()
                return
            draft_attempts.append((route.request.headers.get("idempotency-key"), route.request.post_data))
            result = route.fetch()
            draft_response.append((result.status, result.json()))
            if len(draft_attempts) == 1:
                route.abort()
            else:
                route.fulfill(response=result)
        manager.route(draft_pattern, lose_draft)
        manager.get_by_role("button", name="Save draft", exact=True).click()
        self.ready(manager, "Purchase orders")
        self.assertEqual(len(draft_response), 1)
        self.assertEqual(draft_response[0][0], 200)
        po_id = draft_response[0][1]["id"]
        ref = f"PO-{po_id:04d}"
        warning = manager.locator(".procurement-warning")
        self.expect(warning).to_contain_text("Draft creation not confirmed")
        self.expect(warning).to_contain_text(ref)
        self.expect(manager.get_by_role("button", name="Create purchase order", exact=True)).to_have_count(0)
        self.expect(manager.locator("#procurementTable tbody tr").filter(has_text="QA synthetic supplier")).to_have_count(1)
        def draft_snapshot():
            with sqlite3.connect(self.fixture_db) as db:
                return (db.execute("SELECT * FROM pos WHERE supplier_id=(SELECT supplier_id FROM pos WHERE id=?) ORDER BY id",
                                   (po_id,)).fetchall(),
                        db.execute("SELECT * FROM audit WHERE entity='PO' AND ref=? ORDER BY id", (po_id,)).fetchall())
        snapshot = draft_snapshot()
        self.assertEqual([len(rows) for rows in snapshot], [1, 1])
        self.assertEqual(len(draft_attempts), 1)
        manager.get_by_role("button", name="Retry original draft", exact=True).click()
        self.ready(manager, ref)
        self.assertEqual(len(draft_attempts), 2)
        self.assertTrue(draft_attempts[0][0])
        self.assertEqual(draft_attempts[0], draft_attempts[1])
        self.assertEqual(draft_response[0], draft_response[1])
        self.assertEqual(draft_snapshot(), snapshot)
        self.expect(warning).to_have_count(0)
        manager.unroute(draft_pattern, lose_draft)
        self.expect(manager.locator(".procurement-summary .pill")).to_have_text("Draft")
        self.expect(manager.get_by_role("button", name="View purchase order document", exact=True)).to_have_count(0)
        manager.goto(self.url + f"/#/purchase-order-document/{po_id}")
        self.ready(manager, "Purchase order document")
        self.expect(manager.locator("#procurementDocument")).to_have_count(0)
        self.expect(manager.get_by_role("button", name="Print / save PDF", exact=True)).to_have_count(0)
        manager.get_by_role("button", name="Back to purchase order", exact=True).click()
        self.ready(manager, ref)
        manager.get_by_role("button", name="Approve", exact=True).click()
        self.ready(manager, "Approve " + ref)
        approval_pattern = f"**/api/v1/purchase-orders/{po_id}/approve"
        approval_attempts, approval_response = [], []
        def lose_approval(route):
            approval_attempts.append((route.request.headers.get("idempotency-key"), route.request.post_data))
            result = route.fetch()
            approval_response.append((result.status, result.json()))
            if len(approval_attempts) == 1:
                route.abort()
            else:
                route.fulfill(response=result)
        manager.route(approval_pattern, lose_approval)
        manager.get_by_role("button", name="Approve purchase order", exact=True).click()
        self.ready(manager, ref)
        self.assertEqual(len(approval_response), 1)
        self.assertEqual(approval_response[0][0], 200)
        self.expect(manager.locator(".procurement-summary .pill")).to_have_text("Approved")
        self.expect(manager.get_by_role("button", name="Approve", exact=True)).to_have_count(0)
        self.expect(manager.locator("#main")).to_contain_text("Approval response not confirmed")
        self.expect(manager.get_by_role("button", name="View purchase order document", exact=True)).to_have_count(0)
        approval_snapshot = draft_snapshot()
        self.assertEqual([len(rows) for rows in approval_snapshot], [1, 2])
        retry = manager.get_by_role("button", name="Retry original approval", exact=True)
        self.expect(retry).to_be_visible()
        manager.get_by_role("button", name="Refresh detail", exact=True).click()
        self.ready(manager, ref)
        self.expect(retry).to_be_visible()
        self.assertEqual(len(approval_attempts), 1)
        retry.click()
        self.ready(manager, ref)
        self.expect(retry).to_have_count(0)
        self.assertEqual(len(approval_attempts), 2)
        self.assertTrue(approval_attempts[0][0])
        self.assertEqual(approval_attempts[0], approval_attempts[1])
        self.assertEqual(approval_response[0], approval_response[1])
        self.assertEqual(draft_snapshot(), approval_snapshot)
        manager.unroute(approval_pattern, lose_approval)

        # Approved supplier handoff is a read-only, manager-only document. The
        # native print call is replaced by a counter so real Chromium exercises
        # the action without launching an OS print dialog or saving a PDF.
        manager.get_by_role("button", name="View purchase order document", exact=True).click()
        self.ready(manager, "Purchase order document")
        document = manager.locator("#procurementDocument")
        self.expect(document).to_be_visible()
        for value in (ref, "QA synthetic supplier", "Garden hand sprayer", "2027-01-10", "₱75.00", "₱300.00", "Approved"):
            self.expect(document).to_contain_text(value)
        self.expect(document).not_to_contain_text("QA receiving desk")
        self.assertTrue(manager.url.endswith(f"#/purchase-order-document/{po_id}"))
        # The deep link is a fresh authorized read, not private data in the URL.
        manager.reload()
        self.ready(manager, "Purchase order document")
        self.expect(document).to_contain_text(ref)
        self.expect(manager.locator('#sidebar [data-act="nav:Purchase orders"]')).to_have_attribute("aria-current", "page")
        manager.evaluate("""() => {
            window.__qaPrintCalls = 0;
            window.print = () => {
                window.__qaPrintCalls++;
                document.documentElement.dataset.qaPrintCalls = String(window.__qaPrintCalls);
            };
        }""")
        print_button = manager.get_by_role("button", name="Print / save PDF", exact=True)
        detail_pattern = f"**/api/v1/purchase-orders/{po_id}"
        doc_requests = []
        def track_document_requests(request):
            if "/api/v1/" in request.url:
                doc_requests.append(request.method)
        manager.on("request", track_document_requests)
        try:
            with manager.expect_request(lambda r: r.method == "GET" and urlsplit(r.url).path == f"/api/v1/purchase-orders/{po_id}"):
                print_button.click()
            # Locator assertion polls the test stub's DOM marker without the
            # string evaluation that wait_for_function attempts in the page.
            self.expect(manager.locator("html")).to_have_attribute("data-qa-print-calls", "1")
            self.assertTrue(doc_requests)
            self.assertTrue(all(method == "GET" for method in doc_requests))
            self.assertEqual(draft_snapshot(), approval_snapshot)

            # In print media, only the handoff article is visible. Navigation,
            # interactive controls and internal receiving history do not print.
            manager.emulate_media(media="print")
            try:
                self.expect(document).to_be_visible()
                self.expect(manager.locator("#sidebar")).to_be_hidden()
                self.expect(manager.locator(".topbar")).to_be_hidden()
                self.expect(print_button).to_be_hidden()
                self.expect(document).to_contain_text("₱300.00")
            finally:
                manager.emulate_media(media="screen")

            # A failed independent verification must remove the stale preview,
            # and only an explicit new read can enable printing again.
            def unavailable_document(route):
                route.fulfill(status=503, json={"detail": "Synthetic verification unavailable"})
            manager.route(detail_pattern, unavailable_document)
            try:
                print_button.click()
                self.expect(document).to_have_count(0)
                self.expect(print_button).to_have_count(0)
                self.assertEqual(manager.evaluate("window.__qaPrintCalls"), 1)
            finally:
                manager.unroute(detail_pattern, unavailable_document)
            refresh = manager.locator('[data-act^="po-document-refresh"]')
            self.expect(refresh).to_be_visible()
            refresh.click()
            self.ready(manager, "Purchase order document")
            self.expect(document).to_contain_text(ref)

            # Even a valid, authorized detail response can contain changed
            # supplier-facing values. Never print an unreviewed replacement.
            def changed_document(route):
                result = route.fetch()
                self.assertEqual(result.status, 200)
                route.fulfill(response=result, json={**result.json(), "supplier": "Changed QA supplier"})
            manager.route(detail_pattern, changed_document)
            try:
                print_button.click()
                self.expect(document).to_have_count(0)
                self.expect(print_button).to_have_count(0)
                self.assertEqual(manager.evaluate("window.__qaPrintCalls"), 1)
            finally:
                manager.unroute(detail_pattern, changed_document)
            refresh.click()
            self.ready(manager, "Purchase order document")
            self.expect(document).to_contain_text("QA synthetic supplier")
            self.assertEqual(draft_snapshot(), approval_snapshot)
            self.assertTrue(all(method == "GET" for method in doc_requests))
        finally:
            manager.remove_listener("request", track_document_requests)

        staff = self.start_role("staff", 768)
        staff.goto(self.url + f"/#/purchase-order-document/{po_id}")
        self.ready(staff)
        self.expect(staff.locator("#procurementDocument")).to_have_count(0)
        self.expect(staff.get_by_role("button", name="Print / save PDF", exact=True)).to_have_count(0)
        self.expect(staff.locator("#main")).not_to_contain_text("₱75.00")
        self.go(staff, "Purchase orders", 768)
        staff.get_by_role("button", name="View " + ref, exact=True).click()
        self.ready(staff, ref)
        self.expect(staff.locator("#main")).not_to_contain_text("Unit cost")
        self.expect(staff.get_by_role("button", name="Approve", exact=True)).to_have_count(0)
        self.expect(staff.get_by_role("button", name="View purchase order document", exact=True)).to_have_count(0)
        staff.get_by_role("button", name="Receive", exact=True).click()
        self.ready(staff, "Receive goods · " + ref)
        staff.get_by_label("Accepted quantity").fill("2")
        staff.get_by_label("Rejected quantity").fill("1")
        self.assertTrue(staff.locator('[name="reason"]').evaluate("(el) => el.required"))
        self.expect(staff.locator("#procurementReceiptPreview")).to_contain_text("Outstanding after receipt: 2")
        staff.get_by_label("Rejection reason / notes").fill("Synthetic damaged items")
        staff.get_by_label("Lot reference (optional)").fill("QA-LOT-1")
        staff.get_by_label("Expiry date (optional)").fill("2027-06-30")
        staff.get_by_role("button", name="Post receipt", exact=True).click()
        self.ready(staff, "Goods receipt recorded")
        partial_ref = staff.locator(".procurement-success h2").inner_text()
        staff.get_by_role("button", name="View purchase order", exact=True).click()
        self.ready(staff, ref)
        self.expect(staff.locator(".procurement-summary .pill")).to_have_text("Partial")
        self.expect(staff.locator("#main tbody tr")).to_have_count(1)
        self.expect(staff.locator("#main tbody tr")).to_contain_text("QA-LOT-1")

        # A progressed PO document remains the original ordered quantity and
        # cost, not a new order for its outstanding units. The external handoff
        # excludes local inspection details. Check mobile layout and fresh read.
        manager.set_viewport_size({"width": 390, "height": 900})
        manager.reload()
        self.ready(manager, "Purchase order document")
        self.expect(document).to_contain_text("Partial")
        self.expect(document).to_contain_text("₱300.00")
        self.expect(document).not_to_contain_text("QA-LOT-1")
        self.expect(document).not_to_contain_text("Synthetic damaged items")
        self.expect(document).not_to_contain_text(partial_ref)

        # A synthetic gateway 429 after the real successful final receipt is
        # uncertain. The full order must still expose a safe, identical retry.
        receipt_pattern = f"**/api/v1/purchase-orders/{po_id}/receipts"
        attempts, first_receipt = [], []
        def lose_receipt(route):
            request = route.request
            attempts.append((request.headers.get("idempotency-key"), request.post_data))
            if len(attempts) == 1:
                result = route.fetch()
                first_receipt.append((result.status, result.json()))
                route.fulfill(status=429, content_type="application/json", body='{"detail":"Synthetic gateway response"}')
            else:
                route.continue_()
        staff.route(receipt_pattern, lose_receipt)
        staff.get_by_role("button", name="Receive", exact=True).click()
        self.ready(staff, "Receive goods · " + ref)
        staff.get_by_label("Accepted quantity").fill("2")
        staff.get_by_label("Lot reference (optional)").fill("QA-LOT-2")
        staff.get_by_role("button", name="Post receipt", exact=True).click()
        self.ready(staff, ref)
        self.assertEqual(first_receipt[0][0], 200)
        final_ref = "REC-" + str(first_receipt[0][1]["receipt_id"])
        self.expect(staff.locator(".procurement-summary .pill")).to_have_text("Received")
        self.expect(staff.get_by_role("button", name="Recover receipt", exact=True)).to_be_visible()
        staff.get_by_role("button", name="Recover receipt", exact=True).click()
        self.ready(staff, "Receive goods · " + ref)
        self.expect(staff.get_by_label("Accepted quantity")).to_have_value("2")
        self.expect(staff.get_by_label("Accepted quantity")).to_be_disabled()
        self.expect(staff.get_by_label("Lot reference (optional)")).to_have_value("QA-LOT-2")
        staff.get_by_role("button", name="Retry same receipt", exact=True).click()
        self.ready(staff, "Goods receipt recorded")
        self.assertEqual(len(attempts), 2)
        self.assertTrue(attempts[0][0])
        self.assertEqual(attempts[0], attempts[1])
        self.expect(staff.locator(".procurement-success h2")).to_have_text(final_ref)
        staff.unroute(receipt_pattern, lose_receipt)
        staff.get_by_role("button", name="View purchase order", exact=True).click()
        self.ready(staff, ref)
        history = staff.locator("#main tbody tr")
        self.expect(history).to_have_count(2)
        self.expect(history.filter(has_text=partial_ref)).to_have_count(1)
        self.expect(history.filter(has_text=final_ref)).to_have_count(1)
        self.expect(staff.get_by_role("button", name="Recover receipt", exact=True)).to_have_count(0)
        staff.get_by_role("button", name="View stock ledger", exact=True).click()
        self.ready(staff, "Garden hand sprayer")
        moves = staff.locator("#main tbody tr").filter(has_text="Receipt")
        self.expect(moves).to_have_count(2)
        self.expect(moves.filter(has_text=partial_ref)).to_contain_text("+2")
        self.expect(moves.filter(has_text=final_ref)).to_contain_text("+2")

    def test_purchase_order_mutation_acknowledgement_and_receipt_verification(self):
        # All data and actual writes are confined to this suite's disposable
        # SQLite loopback server. Use isolated listings rather than shared seed
        # products so exact stock and ledger assertions are independent.
        prefix = "QA-S14S15-" + secrets.token_hex(4)
        manager = self.start_role("manager", 1024)
        staff = self.start_role("staff", 390)

        def get(page, path):
            headers = {"Authorization": "Bearer " + page.evaluate("sessionStorage.getItem('agri_token')")}
            result = page.request.get(self.url + "/api/v1" + path, headers=headers)
            self.assertEqual(result.status, 200)
            return result.json()

        own = get(manager, "/me")["store_id"]
        self.assertEqual(get(staff, "/me")["store_id"], own)
        created = "2026-06-19T16:05:00+00:00"
        with sqlite3.connect(self.fixture_db) as db:
            db.execute("PRAGMA foreign_keys=ON")
            supplier_id = db.execute(
                "INSERT INTO suppliers(store_id,name,contact,lead_days,active) VALUES(?,?,?,?,1)",
                (own, prefix + " supplier", "Synthetic local only", 2),
            ).lastrowid
            listing_id = db.execute(
                "INSERT INTO listings(store_id,sku,name,category,unit,price,on_hand,threshold,active) "
                "VALUES(?,?,?,?,?,?,?,?,1)",
                (own, prefix, prefix + " product", "Seeds", "QA bag", 19900, 8, 1),
            ).lastrowid
            po_ids = [
                db.execute(
                    "INSERT INTO pos(store_id,supplier_id,listing_id,qty,cost,received,status,eta,created) "
                    "VALUES(?,?,?,?,?,0,'Draft',?,?)",
                    (own, supplier_id, listing_id, 4, 12345, "2027-04-15", created),
                ).lastrowid for _ in range(2)
            ]

        def clean():
            with sqlite3.connect(self.fixture_db) as db:
                db.execute("PRAGMA foreign_keys=ON")
                for po_id in po_ids:
                    db.execute("DELETE FROM idempotency WHERE operation=?", (f"receipt:{po_id}",))
                    db.execute("DELETE FROM receipts WHERE po_id=?", (po_id,))
                    db.execute("DELETE FROM audit WHERE entity='PO' AND ref=?", (po_id,))
                    db.execute("DELETE FROM pos WHERE id=?", (po_id,))
                db.execute("DELETE FROM movements WHERE listing_id=?", (listing_id,))
                db.execute("DELETE FROM audit WHERE entity='Inventory' AND ref=?", (listing_id,))
                db.execute("DELETE FROM listings WHERE id=?", (listing_id,))
                db.execute("DELETE FROM suppliers WHERE id=?", (supplier_id,))

        self.addCleanup(clean)

        def open_po(page, po_id):
            page.goto(self.url + f"/#/purchase-order-detail/{po_id}")
            self.ready(page, f"PO-{po_id:04d}")

        # One ordinary approval verifies POST and newly read actual detail.
        # The second real approval deliberately returns an invalid 2xx body.
        # Despite the persisted Approved status, do not report this request as
        # confirmed and do not repeat the non-idempotent approval.
        for index, po_id in enumerate(po_ids):
            ref = f"PO-{po_id:04d}"
            detail_path = f"/api/v1/purchase-orders/{po_id}"
            approve_path = detail_path + "/approve"
            approval_pattern = "**" + approve_path
            writes, fresh_reads = [], []

            def record_detail(request):
                if request.method == "GET" and urlsplit(request.url).path == detail_path and writes:
                    fresh_reads.append(request.url)

            def approval(route):
                result = route.fetch()
                self.assertEqual(result.status, 200)
                actual = result.json()
                writes.append(actual)
                if index and len(writes) == 1:
                    route.fulfill(response=result, json={**actual, "status": "Draft"})
                else:
                    route.fulfill(response=result)

            open_po(manager, po_id)
            manager.get_by_role("button", name="Approve", exact=True).click()
            self.ready(manager, "Approve " + ref)
            manager.on("request", record_detail)
            manager.route(approval_pattern, approval)
            try:
                manager.get_by_role("button", name="Approve purchase order", exact=True).click()
                self.ready(manager, ref)
                self.assertEqual(len(writes), 1)
                self.assertEqual(writes[0]["status"], "Approved")
                self.assertTrue(fresh_reads, "Approval did not re-read its current server record")
                self.expect(manager.locator(".procurement-summary .pill")).to_have_text("Approved")
                self.expect(manager.get_by_role("button", name="Approve", exact=True)).to_have_count(0)
                if index:
                    self.expect(manager.locator("#main")).to_contain_text("Approval response not confirmed")
                    self.expect(manager.locator("#toast")).not_to_have_text("Purchase order approved")
                    retry = manager.get_by_role("button", name="Retry original approval", exact=True)
                    self.expect(retry).to_be_visible()
                    self.assertEqual(len(writes), 1)
                    retry.click()
                    self.ready(manager, ref)
                    self.assertEqual(len(writes), 2)
                    self.assertEqual(writes[0], writes[1])
                    self.expect(retry).to_have_count(0)
                else:
                    self.expect(manager.locator("#main")).not_to_contain_text("Approval response not confirmed")
                self.assertEqual(get(manager, f"/purchase-orders/{po_id}")["status"], "Approved")
            finally:
                manager.unroute(approval_pattern, approval)
                manager.remove_listener("request", record_detail)
        with sqlite3.connect(self.fixture_db) as db:
            for po_id in po_ids:
                self.assertEqual(db.execute(
                    "SELECT COUNT(*) FROM audit WHERE entity='PO' AND ref=? AND action='Approved'",
                    (po_id,),
                ).fetchone()[0], 1)

        # Staff can use actual current status. A normal partial receipt includes
        # both accepted and rejected quantities and normalized text metadata.
        po_id = po_ids[1]
        ref = f"PO-{po_id:04d}"
        detail_path = f"/api/v1/purchase-orders/{po_id}"
        receipt_path = detail_path + "/receipts"
        open_po(staff, po_id)
        self.expect(staff.locator("#main")).not_to_contain_text("Unit cost")
        self.expect(staff.get_by_role("button", name="Approve", exact=True)).to_have_count(0)
        staff.get_by_role("button", name="Receive", exact=True).click()
        self.ready(staff, "Receive goods · " + ref)
        staff.get_by_label("Accepted quantity").fill("2")
        staff.get_by_label("Rejected quantity").fill("1")
        staff.get_by_label("Lot reference (optional)").fill("  QA-LOT-ONE  ")
        staff.get_by_label("Expiry date (optional)").fill("2027-06-30")
        staff.get_by_label("Rejection reason / notes").fill("  Damaged package  ")
        with staff.expect_response(lambda response: response.request.method == "POST" and
                                   urlsplit(response.url).path == receipt_path) as partial:
            staff.get_by_role("button", name="Post receipt", exact=True).click()
        self.assertEqual(partial.value.status, 200)
        first_id = partial.value.json()["receipt_id"]
        self.ready(staff, "Goods receipt recorded")
        self.expect(staff.locator(".procurement-success h2")).to_have_text(f"REC-{first_id}")
        staff.get_by_role("button", name="View purchase order", exact=True).click()
        self.ready(staff, ref)
        partial_detail = get(staff, f"/purchase-orders/{po_id}")
        self.assertNotIn("cost", partial_detail)
        self.assertEqual(partial_detail["received"], 2)
        self.assertEqual(partial_detail["outstanding"], 2)
        first_receipt = partial_detail["receipt_history"][0]
        self.assertEqual((first_receipt["accepted"], first_receipt["rejected"], first_receipt["lot"],
                          first_receipt["expiry"], first_receipt["reason"]),
                         (2, 1, "QA-LOT-ONE", "2027-06-30", "Damaged package"))

        # Stock posting evidence is a read-only drill-through of the exact
        # selected receipt, not a second receipt or a filtered balance guess.
        ledger_path = f"/inventory/{listing_id}/movements"
        actual_movement = next(row for row in get(staff, ledger_path)
                               if row["source"] == f"REC-{first_id}")
        evidence = staff.locator("#procurementReceiptEvidence")
        self.expect(evidence).to_be_hidden()
        ledger_pattern = "**/api/v1" + ledger_path
        checks = []
        def wrong_movement(route):
            self.assertEqual(route.request.method, "GET")
            response = route.fetch()
            self.assertEqual(response.status, 200)
            checks.append(route.request.url)
            rows = response.json()
            route.fulfill(response=response, json=[{**row, "delta": row["delta"] + 1}
                                                   if row["source"] == f"REC-{first_id}" else row
                                                   for row in rows])
        staff.route(ledger_pattern, wrong_movement)
        try:
            staff.get_by_role("button", name=f"Verify stock posting for REC-{first_id}", exact=True).click()
            self.expect(evidence).to_contain_text("Stock posting could not be verified")
            self.expect(evidence).not_to_contain_text("Verified matching stock movement")
            self.assertEqual(len(checks), 1)
        finally:
            staff.unroute(ledger_pattern, wrong_movement)
        evidence.get_by_role("button", name="Check again", exact=True).click()
        self.expect(evidence).to_contain_text("Verified matching stock movement")
        self.expect(evidence).to_contain_text(f"#{actual_movement['id']}")
        self.expect(evidence).to_contain_text("+2")
        self.expect(evidence).not_to_contain_text("Unit cost")
        self.no_page_overflow(staff)
        evidence.get_by_role("button", name="Close stock evidence", exact=True).click()
        self.expect(evidence).to_be_hidden()

        # Commit the real final receipt, but first substitute the previously
        # observed receipt ID in its response. Then replay the exact same
        # idempotent request and tamper only its first fresh GET's receipt
        # metadata. Neither inconsistent 2xx response may clear recovery.
        # A definitive-looking rejection on a subsequent retry also does not
        # prove the original operation failed. Finally verify the real replay.
        final_attempts, final_values, tampered_reads = [], [], []
        tamper_next_detail = [False]

        def final_receipt(route):
            request = route.request
            final_attempts.append((request.headers.get("idempotency-key"), request.post_data))
            attempt = len(final_attempts)
            if attempt == 3:
                route.fulfill(status=409, json={"detail": "Synthetic retry rejection"})
                return
            response = route.fetch()
            self.assertEqual(response.status, 200)
            actual = response.json()
            final_values.append(actual)
            if attempt == 1:
                route.fulfill(response=response, json={**actual, "receipt_id": first_id})
            elif attempt == 2:
                tamper_next_detail[0] = True
                route.fulfill(response=response)
            else:
                route.fulfill(response=response)

        def detail(route):
            if not tamper_next_detail[0]:
                route.continue_()
                return
            tamper_next_detail[0] = False
            response = route.fetch()
            value = response.json()
            history = [{**r, "lot": "Incorrect fresh receipt metadata"} if
                       r["id"] == final_values[0]["receipt_id"] else r
                       for r in value["receipt_history"]]
            tampered_reads.append(True)
            route.fulfill(response=response, json={**value, "receipt_history": history})

        receipt_pattern, detail_pattern = "**" + receipt_path, "**" + detail_path
        staff.route(receipt_pattern, final_receipt)
        staff.route(detail_pattern, detail)
        try:
            staff.get_by_role("button", name="Receive", exact=True).click()
            self.ready(staff, "Receive goods · " + ref)
            staff.get_by_label("Accepted quantity").fill("2")
            staff.get_by_label("Lot reference (optional)").fill("  QA-LOT-TWO  ")
            staff.get_by_label("Expiry date (optional)").fill("2027-07-01")
            staff.get_by_label("Rejection reason / notes").fill("  Final delivery  ")
            staff.get_by_role("button", name="Post receipt", exact=True).click()
            for attempt in (1, 2, 3):
                self.ready(staff, ref)
                self.assertEqual(len(final_attempts), attempt)
                self.expect(staff.locator(".procurement-success")).to_have_count(0)
                self.expect(staff.locator("#toast")).not_to_have_text("Receipt recorded")
                self.expect(staff.locator(".procurement-summary .pill")).to_have_text("Received")
                self.expect(staff.locator("#main")).to_contain_text("previous receipt has no confirmed response")
                self.expect(staff.get_by_role("button", name="Receive", exact=True)).to_have_count(0)
                staff.get_by_role("button", name="Recover receipt", exact=True).click()
                self.ready(staff, "Receive goods · " + ref)
                self.expect(staff.get_by_label("Accepted quantity")).to_have_value("2")
                self.expect(staff.get_by_label("Accepted quantity")).to_be_disabled()
                self.expect(staff.get_by_label("Rejected quantity")).to_have_value("0")
                self.expect(staff.get_by_label("Lot reference (optional)")).to_have_value("  QA-LOT-TWO  ")
                self.expect(staff.get_by_label("Expiry date (optional)")).to_have_value("2027-07-01")
                self.expect(staff.get_by_label("Rejection reason / notes")).to_have_value("  Final delivery  ")
                staff.get_by_role("button", name="Retry same receipt", exact=True).click()
            self.ready(staff, "Goods receipt recorded")
            self.assertEqual(len(final_attempts), 4)
            self.assertEqual(len(tampered_reads), 1)
            self.assertTrue(final_attempts[0][0])
            self.assertTrue(all(a == final_attempts[0] for a in final_attempts))
            self.assertEqual(len(final_values), 3)
            final_id = final_values[0]["receipt_id"]
            self.assertNotEqual(final_id, first_id)
            self.assertTrue(all(v["receipt_id"] == final_id for v in final_values))
            self.expect(staff.locator(".procurement-success h2")).to_have_text(f"REC-{final_id}")
        finally:
            staff.unroute(receipt_pattern, final_receipt)
            staff.unroute(detail_pattern, detail)
        staff.get_by_role("button", name="View purchase order", exact=True).click()
        self.ready(staff, ref)
        self.expect(staff.get_by_role("button", name="Recover receipt", exact=True)).to_have_count(0)
        self.expect(staff.locator("#main")).not_to_contain_text("Unit cost")
        detail = get(staff, f"/purchase-orders/{po_id}")
        self.assertTrue(detail["history_reconciled"])
        self.assertEqual((detail["received"], detail["outstanding"], detail["rejected_total"]), (4, 0, 1))
        self.assertEqual([r["id"] for r in detail["receipt_history"]], [final_id, first_id])
        final_record = detail["receipt_history"][0]
        self.assertEqual((final_record["accepted"], final_record["rejected"], final_record["lot"],
                          final_record["expiry"], final_record["reason"]),
                         (2, 0, "QA-LOT-TWO", "2027-07-01", "Final delivery"))
        with sqlite3.connect(self.fixture_db) as db:
            self.assertEqual(db.execute("SELECT on_hand,reserved FROM listings WHERE id=?", (listing_id,)).fetchone(),
                             (12, 0))
            self.assertEqual(db.execute(
                "SELECT source,delta FROM movements WHERE listing_id=? AND kind='Receipt' ORDER BY id",
                (listing_id,),
            ).fetchall(), [(f"REC-{first_id}", 2), (f"REC-{final_id}", 2)])
            self.assertEqual(db.execute("SELECT COUNT(*) FROM receipts WHERE po_id=?", (po_id,)).fetchone()[0], 2)
            self.assertEqual(db.execute(
                "SELECT COUNT(*) FROM idempotency WHERE operation=?", (f"receipt:{po_id}",),
            ).fetchone()[0], 2)

        # Use the other already-approved PO for a genuine rejection-only
        # receipt. Both accepted receipts above remain in the same listing
        # ledger, so absence is checked by the exact receipt source, not by
        # assuming an empty ledger or a zero current stock quantity.
        rejected_po = po_ids[0]
        open_po(staff, rejected_po)
        staff.get_by_role("button", name="Receive", exact=True).click()
        self.ready(staff, f"Receive goods · PO-{rejected_po:04d}")
        staff.get_by_label("Accepted quantity").fill("0")
        staff.get_by_label("Rejected quantity").fill("1")
        staff.get_by_label("Rejection reason / notes").fill("Rejected delivery")
        with staff.expect_response(lambda response: response.request.method == "POST" and
                                   urlsplit(response.url).path == f"/api/v1/purchase-orders/{rejected_po}/receipts") as rejection:
            staff.get_by_role("button", name="Post receipt", exact=True).click()
        self.assertEqual(rejection.value.status, 200)
        rejected_id = rejection.value.json()["receipt_id"]
        self.ready(staff, "Goods receipt recorded")
        open_po(manager, rejected_po)
        manager.get_by_role("button", name=f"Verify stock posting for REC-{rejected_id}", exact=True).click()
        evidence = manager.locator("#procurementReceiptEvidence")
        self.expect(evidence).to_contain_text("Verified no movement with this receipt reference in the current listing ledger")
        self.expect(evidence).to_contain_text("None (rejection-only receipt)")
        self.no_page_overflow(manager)
        with sqlite3.connect(self.fixture_db) as db:
            self.assertEqual(db.execute("SELECT on_hand,reserved FROM listings WHERE id=?", (listing_id,)).fetchone(),
                             (12, 0))
            self.assertEqual(db.execute("SELECT COUNT(*) FROM movements WHERE listing_id=? AND source=?",
                                        (listing_id, f"REC-{rejected_id}")).fetchone()[0], 0)

        # Staff mobile route: the register uses actual posted receipts and never
        # turns historical accepted quantities into remaining lot balances.
        staff.goto(self.url + f"/#/inventory-detail/{listing_id}")
        self.ready(staff, prefix + " product")
        history=staff.locator("#mg-lot-history")
        staff.get_by_role("button",name="Load receipt history",exact=True).click()
        for receipt_id in (first_id,final_id,rejected_id):
            self.expect(history).to_contain_text(f"REC-{receipt_id}")
        self.expect(history).to_contain_text("Not recorded")
        self.expect(history).not_to_contain_text("Unit cost")
        staff.locator("#mg-lot-expiry").fill("2027-06-30")
        staff.get_by_role("button",name="Load receipt history",exact=True).click()
        self.expect(history).to_contain_text("Recorded expiry on or before 2027-06-30")
        self.expect(history).to_contain_text("QA-LOT-ONE")
        self.expect(history).not_to_contain_text(f"REC-{final_id}")
        self.expect(history).not_to_contain_text(f"REC-{rejected_id}")
        self.no_page_overflow(staff)
        staff.get_by_role("button",name=f"View purchase order PO-{po_id:04d} for REC-{first_id}",exact=True).click()
        self.ready(staff, f"PO-{po_id:04d}")

    def test_manager_supplier_maintenance_and_existing_purchase_order(self):
        manager = self.start_role("manager", 1024)
        self.go(manager, "Suppliers", 1024)
        name = "QA supplier maintenance " + secrets.token_hex(4)
        updated = name + " updated"
        manager.get_by_role("button", name="Add supplier", exact=True).click()
        self.ready(manager, "New supplier")
        manager.get_by_label("Supplier name").fill(name)
        manager.get_by_label("Contact details").fill("Synthetic purchasing desk")
        manager.get_by_label("Lead time (days)").fill("2")
        manager.get_by_role("button", name="Create supplier", exact=True).click()
        self.ready(manager, name)

        headers = {"Authorization": "Bearer " + manager.evaluate("sessionStorage.getItem('agri_token')")}
        supplier_url = self.url + "/api/v1/suppliers"
        def supplier():
            response = manager.request.get(supplier_url, headers=headers)
            self.assertEqual(response.status, 200)
            return next(s for s in response.json() if s["id"] == supplier_id)
        initial = manager.request.get(supplier_url, headers=headers)
        self.assertEqual(initial.status, 200)
        supplier_id = next(s["id"] for s in initial.json() if s["name"] == name)

        self.go(manager, "Purchase orders", 1024)
        manager.get_by_role("button", name="Create purchase order", exact=True).click()
        self.ready(manager, "Create purchase order")
        manager.locator('#procurementDraft select[name="supplier_id"]').select_option(value=str(supplier_id))
        manager.locator('#procurementDraft select[name="listing_id"]').select_option(value="4")
        manager.get_by_label("Expected delivery date").fill("2027-02-10")
        manager.get_by_label("Ordered quantity").fill("3")
        manager.get_by_label("Unit cost (PHP)").fill("80")
        manager.get_by_role("button", name="Save draft", exact=True).click()
        # The draft save uses a real server response and navigates to the PO.
        self.expect(manager.locator("#main:not([aria-busy='true']) h1")).to_have_text(re.compile(r"^PO-\d+$"))
        ref = manager.locator("#main h1").inner_text()
        po_id = int(ref.split("-")[1])
        self.expect(manager.locator(".procurement-summary .pill")).to_have_text("Draft")

        # Simulate a pre-existing nullable legacy record exclusively in this
        # test's disposable SQLite fixture. The historical PO remains linked.
        with sqlite3.connect(self.fixture_db) as db:
            db.execute("UPDATE suppliers SET contact=NULL WHERE id=?", (supplier_id,))
        self.assertIsNone(supplier()["contact"])
        self.go(manager, "Suppliers", 1024)
        manager.get_by_role("button", name="Details for " + name, exact=True).click()
        self.ready(manager, name)
        manager.get_by_role("button", name="Edit supplier", exact=True).click()
        self.ready(manager, "Edit supplier")
        self.expect(manager.get_by_label("Supplier name")).to_have_value(name)
        self.expect(manager.get_by_label("Contact details")).to_have_value("")
        self.expect(manager.locator("#mg-supplier-form")).to_contain_text(re.compile("contact not recorded", re.I))
        self.expect(manager.locator("#mg-supplier-form")).to_contain_text(re.compile("blank", re.I))
        self.expect(manager.get_by_label("Lead time (days)")).to_have_value("2")
        self.assertIsNone(supplier()["contact"])
        manager.get_by_label("Supplier name").fill(updated)
        manager.get_by_label("Contact details").fill("Synthetic updated desk")
        manager.get_by_label("Lead time (days)").fill("4")
        manager.get_by_label("Supplier status").select_option(label="Inactive")
        manager.get_by_role("button", name="Save changes", exact=True).click()
        self.ready(manager, updated)
        self.expect(manager.locator(".mg-details")).to_contain_text("Synthetic updated desk")
        self.expect(manager.locator(".mg-details")).to_contain_text("4 days")
        self.expect(manager.locator("#main").get_by_text("Inactive", exact=True)).to_be_visible()
        self.expect(manager.locator("#main tbody tr").filter(has_text=ref)).to_have_count(1)
        self.assertEqual((supplier()["active"], supplier()["contact"]), (0, "Synthetic updated desk"))

        # A deactivated supplier is excluded from new drafts, but the old
        # order remains linked to precisely the same supplier ID.
        self.go(manager, "Purchase orders", 1024)
        manager.get_by_role("button", name="Create purchase order", exact=True).click()
        self.ready(manager, "Create purchase order")
        self.expect(manager.locator(f'#procurementDraft select[name="supplier_id"] option[value="{supplier_id}"]')).to_have_count(0)
        self.go(manager, "Purchase orders", 1024)
        manager.get_by_role("button", name="View " + ref, exact=True).click()
        self.ready(manager, ref)
        self.expect(manager.locator(".procurement-summary")).to_contain_text(updated)
        manager.get_by_role("button", name="Approve", exact=True).click()
        self.ready(manager, "Approve " + ref)
        manager.get_by_role("button", name="Approve purchase order", exact=True).click()
        self.ready(manager, ref)
        self.expect(manager.locator(".procurement-summary .pill")).to_have_text("Approved")
        persisted = manager.request.get(self.url + f"/api/v1/purchase-orders/{po_id}", headers=headers)
        self.assertEqual(persisted.status, 200)
        self.assertEqual(persisted.json()["supplier_id"], supplier_id)
        self.assertEqual(persisted.json()["qty"], 3)

        staff = self.start_role("staff", 768)
        self.expect(staff.locator('#sidebar [data-act="nav:Suppliers"]')).to_have_count(0)
        self.go(staff, "Purchase orders", 768)
        staff.get_by_role("button", name="View " + ref, exact=True).click()
        self.ready(staff, ref)
        self.expect(staff.locator(".procurement-summary")).to_contain_text(updated)
        self.expect(staff.locator("#main")).not_to_contain_text("Unit cost")
        self.expect(staff.get_by_role("button", name="Receive", exact=True)).to_be_visible()
        staff.goto(self.url + f"#/supplier-detail/{supplier_id}")
        staff.reload()
        self.ready(staff)
        self.expect(staff.get_by_role("button", name="Edit supplier", exact=True)).to_have_count(0)
        self.expect(staff.locator("#main")).not_to_contain_text("Synthetic updated desk")

        # Recreate a legacy NULL only in the disposable fixture. A fresh write
        # by another tab normalizes it to an empty string. The original form
        # must treat NULL and "" as different optimistic-concurrency snapshots.
        with sqlite3.connect(self.fixture_db) as db:
            db.execute("UPDATE suppliers SET contact=NULL WHERE id=?", (supplier_id,))
        self.go(manager, "Suppliers", 1024)
        manager.get_by_role("button", name="Details for " + updated, exact=True).click()
        self.ready(manager, updated)
        manager.get_by_role("button", name="Edit supplier", exact=True).click()
        self.ready(manager, "Edit supplier")
        previous = supplier()
        expected = {field: previous[field] for field in ("name", "contact", "lead_days", "active")}
        self.assertIsNone(expected["contact"])
        self.expect(manager.get_by_label("Contact details")).to_have_value("")
        self.expect(manager.locator("#mg-supplier-form")).to_contain_text(re.compile("contact not recorded", re.I))
        concurrent = dict(expected, contact="")
        second = manager.request.patch(supplier_url + f"/{supplier_id}", headers=headers,
                                       data={**concurrent, "expected": expected})
        self.assertEqual(second.status, 200)
        manager.get_by_label("Contact details").fill("Stale form contact")
        manager.get_by_role("button", name="Save changes", exact=True).click()
        self.ready(manager, "Suppliers")
        warning = manager.locator(".mg-write-warning")
        self.expect(warning).to_contain_text("Supplier changed since editing")
        self.expect(warning).to_contain_text("Your attempted change was not applied")
        self.assertEqual(supplier()["contact"], "")
        manager.get_by_role("button", name="I reviewed supplier records", exact=True).click()
        self.ready(manager, "Suppliers")

        # Commit the real reactivation, then substitute an uncertain gateway
        # response. The app must review, not submit a second PATCH.
        manager.get_by_role("button", name="Details for " + updated, exact=True).click()
        self.ready(manager, updated)
        manager.get_by_role("button", name="Edit supplier", exact=True).click()
        self.ready(manager, "Edit supplier")
        self.expect(manager.get_by_label("Contact details")).to_have_value("")
        self.expect(manager.locator("#mg-supplier-form")).not_to_contain_text(re.compile("contact not recorded", re.I))
        manager.get_by_label("Contact details").fill("Synthetic concurrent desk")
        manager.get_by_label("Supplier status").select_option(label="Active")
        pattern = f"**/api/v1/suppliers/{supplier_id}"
        writes = []
        def lose_update(route):
            if route.request.method != "PATCH":
                route.continue_()
                return
            result = route.fetch()
            writes.append(result.status)
            route.fulfill(status=503, content_type="application/json",
                          body='{"detail":"Synthetic gateway unavailable"}')
        manager.route(pattern, lose_update)
        manager.get_by_role("button", name="Save changes", exact=True).click()
        self.ready(manager, "Suppliers")
        self.expect(warning).to_contain_text("Supplier change not confirmed")
        self.assertEqual(writes, [200])
        self.assertEqual(supplier()["active"], 1)
        self.expect(manager.get_by_role("button", name="Add supplier", exact=True)).to_have_count(0)
        manager.get_by_role("button", name="I reviewed supplier records", exact=True).click()
        self.ready(manager, "Suppliers")
        manager.unroute(pattern, lose_update)
        self.assertEqual(writes, [200])
        self.go(manager, "Purchase orders", 1024)
        manager.get_by_role("button", name="Create purchase order", exact=True).click()
        self.ready(manager, "Create purchase order")
        self.expect(manager.locator(f'#procurementDraft select[name="supplier_id"] option[value="{supplier_id}"]')).to_have_text(updated)

    def test_supplier_mutations_require_verified_scoped_acknowledgement(self):
        """Real supplier writes require a matching acknowledgement and scoped read."""
        manager = self.start_role("manager", 1024)
        prefix = "QA-S11-" + secrets.token_hex(5)
        name, other_name = prefix + " partner", prefix + " second partner"
        main = manager.locator("#main")
        warning = main.locator(".mg-write-warning")
        headers = {"Authorization": "Bearer " + manager.evaluate("sessionStorage.getItem('agri_token')")}
        supplier_url = self.url + "/api/v1/suppliers"
        me = manager.request.get(self.url + "/api/v1/me", headers=headers)
        self.assertEqual(me.status, 200)
        store_id = me.json()["store_id"]
        pattern = "**/api/v1/suppliers"
        writes, receipts, supplier_reads, patches, patch_receipts = [], [], [], [], []
        create_keys = []
        corrupt_create = [False]
        corrupt_next_read = [False]
        corrupt_after_patch = [True]
        mismatched_reads = []

        def clean():
            # Remove only this test's synthetic records in the isolated DB.
            with sqlite3.connect(self.fixture_db) as db:
                db.execute("PRAGMA foreign_keys=ON")
                for request_key in create_keys:
                    db.execute("DELETE FROM idempotency WHERE operation='supplier-create' AND key=?", (request_key,))
                for (sid,) in db.execute(
                        "SELECT id FROM suppliers WHERE name LIKE ?", (prefix + "%",)).fetchall():
                    for (pid,) in db.execute("SELECT id FROM pos WHERE supplier_id=?", (sid,)).fetchall():
                        db.execute("DELETE FROM receipts WHERE po_id=?", (pid,))
                        db.execute("DELETE FROM audit WHERE entity='PO' AND ref=?", (pid,))
                        db.execute("DELETE FROM pos WHERE id=?", (pid,))
                    db.execute("DELETE FROM audit WHERE entity='Supplier' AND ref=?", (sid,))
                    db.execute("DELETE FROM suppliers WHERE id=?", (sid,))
        self.addCleanup(clean)

        def suppliers(route):
            request = route.request
            if request.method == "POST":
                writes.append(request.post_data_json)
                request_key = request.headers.get("idempotency-key")
                self.assertTrue(request_key)
                create_keys.append(request_key)
                response = route.fetch()
                self.assertEqual(response.status, 200)
                receipt = response.json()
                receipts.append(receipt)
                self.assertEqual(receipt["request_key"], request_key)
                if corrupt_create[0]:
                    # The real second supplier is committed, but the
                    # acknowledgement identifies a known, existing supplier.
                    route.fulfill(response=response, json={**receipt, "id": receipts[0]["id"]})
                else:
                    route.fulfill(response=response)
                return
            self.assertEqual(request.method, "GET")
            response = route.fetch()
            self.assertEqual(response.status, 200)
            rows = response.json()
            self.assertTrue(all(row["store_id"] == store_id for row in rows))
            supplier_reads.append((len(receipts), len(patch_receipts), rows))
            if corrupt_next_read[0]:
                corrupt_next_read[0] = False
                mismatched_reads.append(True)
                # Fresh scoped list is otherwise valid but the selected row
                # contradicts the real PATCH acknowledgement.
                rows = [{**row, "contact": prefix + " stale desk"}
                        if row["id"] == receipts[0]["id"] else row for row in rows]
                route.fulfill(response=response, json=rows)
            else:
                route.fulfill(response=response)

        def open_create(label, contact):
            self.go(manager, "Suppliers", 1024)
            manager.get_by_role("button", name="Add supplier", exact=True).click()
            self.ready(manager, "New supplier")
            form = main.locator("#mg-supplier-form")
            form.get_by_label("Supplier name").fill(label)
            form.get_by_label("Contact details").fill(contact)
            form.get_by_label("Lead time (days)").fill("3")
            return form

        def review(label):
            self.ready(manager, "Suppliers")
            self.expect(warning).to_contain_text("Supplier change not confirmed")
            self.expect(warning).to_contain_text(label)
            self.expect(manager.locator("#toast")).not_to_have_text(
                re.compile(r"Supplier (created|updated)"))
            self.expect(main.get_by_role("button", name="Add supplier", exact=True)).to_have_count(0)
            main.get_by_role("button", name="Details for " + label, exact=True).click()
            self.ready(manager, label)
            self.expect(warning).to_contain_text("Supplier change not confirmed")
            self.expect(main.get_by_role("button", name="Edit supplier", exact=True)).to_have_count(0)
            main.get_by_role("button", name="I reviewed supplier records", exact=True).click()
            self.ready(manager, label)
            self.expect(warning).to_have_count(0)

        manager.route(pattern, suppliers)
        try:
            contact = prefix + " first desk"
            form = open_create(name, contact)
            form.get_by_role("button", name="Create supplier", exact=True).click()
            self.ready(manager, name)
            self.expect(warning).to_have_count(0)
            self.expect(main.locator(".mg-details")).to_contain_text(contact)
            self.assertEqual(writes, [{"name": name, "contact": contact, "lead_days": 3}])
            supplier_id = receipts[0]["id"]
            self.assertTrue(any(n == 1 and any(row["id"] == supplier_id and row["name"] == name
                                              for row in rows) for n, _, rows in supplier_reads))

            corrupt_create[0] = True
            form = open_create(other_name, prefix + " other desk")
            form.get_by_role("button", name="Create supplier", exact=True).click()
            self.ready(manager, "Suppliers")
            self.expect(warning).to_contain_text("Supplier change not confirmed")
            self.expect(warning).to_contain_text(other_name)
            self.expect(main.get_by_role("button", name="Add supplier", exact=True)).to_have_count(0)
            self.expect(main.get_by_role("button", name="I reviewed supplier records", exact=True)).to_have_count(0)
            self.expect(main.get_by_role("button", name="Retry original supplier creation", exact=True)).to_be_visible()
            self.assertEqual(len(writes), 2)  # no automatic retry
            self.assertNotEqual(receipts[0]["id"], receipts[1]["id"])
            self.assertNotEqual(create_keys[0], create_keys[1])
            manager.reload()
            self.ready(manager, "Suppliers")
            self.expect(warning).to_contain_text("For privacy, supplier details were not saved")
            self.assertEqual(len(writes), 2)
            saved = manager.evaluate('JSON.parse(sessionStorage.getItem("agri_pending_supplier_create"))')
            self.assertEqual(set(saved), {"version", "actorId", "storeId", "idem", "existingIds"})
            self.assertEqual(saved["idem"], create_keys[1])
            self.assertNotIn(other_name, json.dumps(saved))
            self.assertNotIn(prefix + " other desk", json.dumps(saved))
            corrupt_create[0] = False
            main.get_by_role("button", name="Re-enter supplier details", exact=True).click()
            self.ready(manager, "Recover supplier creation")
            form = main.locator("#mg-supplier-form")
            self.expect(form.get_by_label("Supplier name")).to_have_value("")
            self.expect(form.get_by_label("Contact details")).to_have_value("")
            self.expect(form.get_by_label("Lead time (days)")).to_have_value("")
            form.get_by_label("Supplier name").fill(other_name)
            form.get_by_label("Contact details").fill(prefix + " other desk")
            form.get_by_label("Lead time (days)").fill("3")
            form.get_by_role("button", name="Retry original creation", exact=True).click()
            self.ready(manager, other_name)
            self.assertIsNone(manager.evaluate('sessionStorage.getItem("agri_pending_supplier_create")'))
            self.expect(warning).to_have_count(0)
            self.expect(main.locator(".mg-details")).to_contain_text(prefix + " other desk")
            self.assertEqual(len(writes), 3)
            self.assertEqual(writes[1], writes[2])
            self.assertEqual(create_keys[1], create_keys[2])
            self.assertEqual(receipts[1], receipts[2])
            self.assertTrue(any(n == 3 and any(row["id"] == receipts[1]["id"] for row in rows)
                                for n, _, rows in supplier_reads))

            # A separate lost response can be recovered read-only without
            # knowing/re-entering supplier details or issuing another POST.
            receipt_name=prefix+" receipt-only partner"
            corrupt_create[0]=True
            form=open_create(receipt_name,prefix+" private desk")
            form.get_by_role("button",name="Create supplier",exact=True).click()
            self.ready(manager,"Suppliers")
            self.assertEqual(len(writes),4)
            manager.reload()
            self.ready(manager,"Suppliers")
            self.expect(warning).to_contain_text("For privacy, supplier details were not saved")
            lookups=[]
            lookup_pattern="**/api/v1/suppliers/creation-receipt"
            def observe_lookup(route):
                self.assertEqual(route.request.method,"GET")
                self.assertEqual(route.request.headers.get("idempotency-key"),create_keys[3])
                self.assertNotIn("?",route.request.url)
                self.assertIsNone(route.request.post_data)
                response=route.fetch()
                self.assertEqual(response.status,200)
                lookups.append(response.json())
                route.fulfill(response=response)
            manager.route(lookup_pattern,observe_lookup)
            try:
                manager.set_viewport_size({"width":390,"height":900})
                main.get_by_role("button",name="Check creation receipt",exact=True).click()
                self.expect(warning).to_contain_text("Original creation receipt verified against a fresh store directory")
                self.expect(warning).to_contain_text(receipt_name)
                self.expect(warning).to_contain_text("original submitted values have not been verified")
                self.assertEqual(lookups,[receipts[3]])
                self.assertEqual(len(writes),4)
                self.no_page_overflow(manager)
                main.get_by_role("button",name="I reviewed supplier records",exact=True).click()
                self.expect(warning).to_have_count(0)
                self.assertIsNone(manager.evaluate('sessionStorage.getItem("agri_pending_supplier_create")'))
            finally:
                manager.unroute(lookup_pattern,observe_lookup)
                corrupt_create[0]=False
                manager.set_viewport_size({"width":1024,"height":900})

            # Set up an actual draft through the scoped local API; the next
            # two supplier edits must not alter its foreign key or quantities.
            po_response = manager.request.post(self.url + "/api/v1/purchase-orders", headers=headers,
                                               data={"supplier_id": supplier_id, "listing_id": 4,
                                                     "qty": 3, "cost": 12345, "eta": "2027-04-15"})
            self.assertEqual(po_response.status, 200)
            po_id = po_response.json()["id"]
            ref = f"PO-{po_id:04d}"

            patch_pattern = f"**/api/v1/suppliers/{supplier_id}"

            def observe_patch(route):
                self.assertEqual(route.request.method, "PATCH")
                patches.append(route.request.post_data_json)
                response = route.fetch()
                self.assertEqual(response.status, 200)
                patch_receipts.append(response.json())
                corrupt_next_read[0] = corrupt_after_patch[0]
                route.fulfill(response=response)

            manager.route(patch_pattern, observe_patch)
            try:
                self.go(manager, "Suppliers", 1024)
                main.get_by_role("button", name="Details for " + name, exact=True).click()
                self.ready(manager, name)
                main.get_by_role("button", name="Edit supplier", exact=True).click()
                self.ready(manager, "Edit supplier")
                form = main.locator("#mg-supplier-form")
                first_edit = prefix + " updated desk"
                form.get_by_label("Contact details").fill(first_edit)
                form.get_by_label("Lead time (days)").fill("5")
                form.get_by_role("button", name="Save changes", exact=True).click()
                review(name)
                self.assertEqual(mismatched_reads, [True])
                self.assertEqual(patches, [{"name": name, "contact": first_edit, "lead_days": 5,
                                            "active": 1, "expected": {"name": name, "contact": contact,
                                                                       "lead_days": 3, "active": 1}}])
                self.expect(main.locator(".mg-details")).to_contain_text(first_edit)
                self.expect(main.locator("tbody tr").filter(has_text=ref)).to_have_count(1)

                # Deliberately start a new edit only after review. Require
                # both the true PATCH and the matching fresh scoped list.
                corrupt_after_patch[0] = False
                main.get_by_role("button", name="Edit supplier", exact=True).click()
                self.ready(manager, "Edit supplier")
                form = main.locator("#mg-supplier-form")
                self.expect(form.get_by_label("Contact details")).to_have_value(first_edit)
                final_contact = prefix + " final desk"
                form.get_by_label("Contact details").fill(final_contact)
                form.get_by_label("Lead time (days)").fill("6")
                form.get_by_label("Supplier status").select_option(label="Inactive")
                form.get_by_role("button", name="Save changes", exact=True).click()
                self.ready(manager, name)
                self.expect(warning).to_have_count(0)
                self.expect(main.locator(".mg-details")).to_contain_text(final_contact)
                self.expect(main.get_by_text("Inactive", exact=True)).to_be_visible()
                self.expect(main.locator("tbody tr").filter(has_text=ref)).to_have_count(1)
                self.assertEqual(len(patches), 2)
                self.assertEqual(patches[1], {"name": name, "contact": final_contact, "lead_days": 6,
                                              "active": 0, "expected": {"name": name, "contact": first_edit,
                                                                         "lead_days": 5, "active": 1}})
                self.assertTrue(any(n == 2 and any(row["id"] == supplier_id
                                                    and row["contact"] == final_contact and row["active"] == 0
                                                    for row in rows) for _, n, rows in supplier_reads))
            finally:
                manager.unroute(patch_pattern, observe_patch)
        finally:
            manager.unroute(pattern, suppliers)

        # Check actual scoped API/DB effects, not the intercepted responses.
        with sqlite3.connect(self.fixture_db) as db:
            self.assertEqual(db.execute(
                "SELECT store_id,name,contact,lead_days,active FROM suppliers WHERE id=?",
                (supplier_id,)).fetchone(), (store_id, name, final_contact, 6, 0))
            self.assertEqual(db.execute(
                "SELECT COUNT(*) FROM suppliers WHERE name IN (?,?)", (name, other_name)).fetchone()[0], 2)
            self.assertEqual(db.execute(
                "SELECT COUNT(*) FROM audit WHERE entity='Supplier' AND ref=? AND action='Created'",
                (supplier_id,)).fetchone()[0], 1)
            self.assertEqual(db.execute(
                "SELECT COUNT(*) FROM audit WHERE entity='Supplier' AND ref=? AND action='Created'",
                (receipts[1]["id"],)).fetchone()[0], 1)
            self.assertEqual(db.execute(
                "SELECT COUNT(*) FROM audit WHERE entity='Supplier' AND ref=? AND action='Created'",
                (receipts[3]["id"],)).fetchone()[0],1)
            self.assertEqual(db.execute(
                "SELECT COUNT(*) FROM audit WHERE entity='Supplier' AND ref=? AND action='Updated'",
                (supplier_id,)).fetchone()[0], 2)
            self.assertEqual(db.execute("SELECT store_id,supplier_id,qty,cost,status FROM pos WHERE id=?",
                                        (po_id,)).fetchone(), (store_id, supplier_id, 3, 12345, "Draft"))

        self.go(manager, "Purchase orders", 1024)
        manager.get_by_role("button", name="Create purchase order", exact=True).click()
        self.ready(manager, "Create purchase order")
        self.expect(main.locator(f'#procurementDraft select[name="supplier_id"] option[value="{supplier_id}"]')).to_have_count(0)
        staff = self.start_role("staff", 768)
        staff_headers = {"Authorization": "Bearer " + staff.evaluate("sessionStorage.getItem('agri_token')")}
        self.assertEqual(staff.request.get(supplier_url, headers=staff_headers).status, 403)
        # Staff can inspect the preserved PO, not supplier contact details.
        self.go(staff, "Purchase orders", 768)
        staff.get_by_role("button", name="View " + ref, exact=True).click()
        self.ready(staff, ref)
        self.expect(staff.locator(".procurement-summary")).to_contain_text(name)
        self.expect(staff.locator("#main")).not_to_contain_text("Unit cost")

    def test_bi_order_status_csv_applied_scope_and_recovery(self):
        """S22/A05: same-scope aggregate CSV from the real isolated report API."""
        manager = self.start_role("manager", 1024)
        admin = self.start_role("admin", 390)
        staff = self.start_role("staff", 768)
        farmer = self.start_role("farmer", 360)
        prefix = "QA-ORDER-CSV-" + secrets.token_hex(5)
        category = prefix + " category"
        day = "2098-03-17"
        first = day + "T00:00:00+00:00"
        last = day + "T23:59:59+00:00"
        listing_ids, order_ids = [], []

        def remove_fixture():
            with sqlite3.connect(self.fixture_db) as db:
                for order_id in order_ids:
                    db.execute("DELETE FROM order_lines WHERE order_id=?", (order_id,))
                    db.execute("DELETE FROM orders WHERE id=?", (order_id,))
                for listing_id in listing_ids:
                    db.execute("DELETE FROM listings WHERE id=?", (listing_id,))
        self.addCleanup(remove_fixture)

        # Direct read-only reporting fixtures in this suite's temporary SQLite
        # file; no browser mutation or production tenant data is involved.
        # Both inclusive UTC endpoints, a prior-day creation with same-day
        # completion, and three current statuses differentiate the report
        # semantics from completion-date sales and line-count aggregation.
        with sqlite3.connect(self.fixture_db) as db:
            def listing(store, label, group, active=1):
                sku = prefix + "-" + label
                lid = db.execute(
                    "INSERT INTO listings(store_id,sku,name,category,unit,price,on_hand,reserved,threshold,active) "
                    "VALUES(?,?,?,?,?,?,?,?,?,?)",
                    (store, sku, prefix + " " + label, group, "pack", 1000, 3, 0, 0, active),
                ).lastrowid
                listing_ids.append(lid)
                return lid

            main_seed = listing(1, "seed", category)
            historical = listing(1, "inactive", category, 0)
            other = listing(1, "other", "Tools")
            second_seed = listing(2, "second", category)

            def order(store, status, created, lines, completed=None):
                order_id = db.execute(
                    "INSERT INTO orders(store_id,farmer_id,status,fulfillment,payment_method,"
                    "payment_status,contact,address,total,created,updated,completed_at,notes) "
                    "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (store, 2, status, "Pickup", "Cash", "Unpaid", prefix + " private contact", "",
                     1000 * len(lines), created, completed or created, completed, prefix),
                ).lastrowid
                order_ids.append(order_id)
                for i, lid in enumerate(lines):
                    db.execute(
                        "INSERT INTO order_lines(order_id,listing_id,name,sku,unit,qty,price) "
                        "VALUES(?,?,?,?,?,?,?)",
                        (order_id, lid, prefix + " product", prefix + "-" + str(i), "pack", 1, 1000),
                    )

            order(1, "Completed", first, [main_seed, historical], completed=last)
            order(1, "Submitted", last, [main_seed, other])
            order(1, "Cancelled", first, [other])
            order(1, "Completed", "2098-03-16T23:59:59+00:00", [main_seed], completed=first)
            order(2, "Ready", first, [second_seed])
            order(2, "Ready", last, [second_seed])
            order(2, "Confirmed", "2098-03-18T00:00:00+00:00", [second_seed])

        manager_expected = [["Completed", "1"], ["Submitted", "1"]]
        second_expected = [["Ready", "2"]]
        aggregate_expected = [["Completed", "1"], ["Ready", "2"], ["Submitted", "1"]]
        header = ["Current status", "Orders"]

        def button(page):
            return page.get_by_role("button", name="Export orders CSV", exact=True)

        def auth_headers(page):
            return {"Authorization": "Bearer " + page.evaluate("sessionStorage.getItem('agri_token')")}

        def tab(page, label="Orders"):
            control = page.get_by_role("group", name="Report sections").get_by_role(
                "button", name=label, exact=True)
            control.click()
            self.expect(control).to_have_attribute("aria-pressed", "true")
            self.no_page_overflow(page)

        def apply(page, start=day, end=day, group=category, store=None):
            page.locator('#biReportFilters input[name="start"]').fill(start)
            page.locator('#biReportFilters input[name="end"]').fill(end)
            page.locator('#biReportFilters select[name="category"]').select_option(value=group)
            if store is not None:
                page.locator('#biReportFilters select[name="store_id"]').select_option(value=store)
            page.get_by_role("button", name="Apply filters", exact=True).click()
            self.ready(page, "Business intelligence")
            self.expect(page.locator(".bi-scope-bar")).to_contain_text(start + " – " + end)
            self.expect(page.locator(".bi-scope-bar")).to_contain_text(group)

        def verify(page, expected, start=day, end=day, group=category, store=None):
            tab(page)
            if expected:
                self.expect(page.locator("#biBreakdown")).to_contain_text(
                    "Denominator: " + str(sum(int(x[1]) for x in expected)) + " matching orders")
                details = page.locator("#biBreakdown details")
                details.get_by_text("Order status source totals", exact=True).click()
                self.expect(details.locator("table")).to_be_visible()
                self.assertEqual([row.locator("td").all_inner_texts()[:2]
                                  for row in details.locator("tbody tr").all()], expected)
            else:
                self.expect(page.locator("#biBreakdown")).to_contain_text("No matching orders")

            params = {"start": start, "end": end, "category": group}
            if store is not None:
                params["store_id"] = str(store)
            report = page.request.get(self.url + "/api/v1/reports", headers=auth_headers(page), params=params)
            self.assertEqual(report.status, 200)
            self.assertEqual([[x["status"], str(x["count"])] for x in report.json()["orders"]], expected)
            self.expect(button(page)).to_be_enabled()
            with page.expect_request("**/api/v1/reports/export/orders?*") as sent, page.expect_download() as info:
                button(page).click()
            self.assertEqual(sent.value.method, "GET")
            self.assertEqual(parse_qs(urlsplit(sent.value.url).query), {k: [v] for k, v in params.items()})
            download = info.value
            self.assertEqual(download.suggested_filename, "agrigrow-orders.csv")
            with open(download.path(), newline="", encoding="utf-8") as source:
                self.assertEqual(list(csv.reader(source)), [header] + expected)
            self.expect(page.locator("#biExportStatus")).to_contain_text("Orders CSV download requested")

        # The actual endpoint must enforce the existing manager/admin scope;
        # no dashboard, staff, or farmer export is added by the new action.
        for page, suffix in ((staff, ""), (farmer, ""), (manager, "?store_id=2")):
            result = page.request.get(self.url + "/api/v1/reports/export/orders" + suffix,
                                      headers=auth_headers(page))
            self.assertEqual(result.status, 403)
        for page in (manager, admin, staff, farmer):
            self.expect(button(page)).to_have_count(0)
        self.expect(staff.locator('#sidebar [data-act="nav:Reports"]')).to_have_count(0)
        self.expect(farmer.locator('[data-act="nav:Reports"]')).to_have_count(0)

        self.go(manager, "Reports", 1024)
        apply(manager)
        self.expect(button(manager)).to_have_count(0)
        tab(manager)
        self.expect(manager.get_by_role("button", name="Open order queue", exact=True)).to_be_visible()
        self.expect(manager.locator('#biReportFilters select[name="store_id"]')).to_have_count(0)
        # An unapplied date and category do not alter the chart or export.
        manager.locator('#biReportFilters input[name="start"]').fill("2098-03-18")
        manager.locator('#biReportFilters input[name="end"]').fill("2098-03-18")
        manager.locator('#biReportFilters select[name="category"]').select_option(value="Tools")
        verify(manager, manager_expected)
        self.expect(manager.locator('#biReportFilters select[name="category"]')).to_have_value("Tools")
        self.expect(manager.locator('#biReportFilters input[name="start"]')).to_have_value("2098-03-18")
        self.expect(manager.locator(".bi-scope-bar")).to_contain_text(category)

        self.go(admin, "Reports", 390)
        apply(admin)
        self.expect(admin.locator(".bi-scope-bar")).to_contain_text("All stores (aggregate)")
        store_selector = admin.locator('#biReportFilters select[name="store_id"]')
        store_selector.select_option(value="2")
        verify(admin, aggregate_expected)
        self.expect(store_selector).to_have_value("2")
        self.expect(admin.get_by_role("button", name="Open order queue", exact=True)).to_have_count(0)
        admin.get_by_role("button", name="Apply filters", exact=True).click()
        self.ready(admin, "Business intelligence")
        self.expect(admin.locator(".bi-scope-bar")).not_to_contain_text("All stores (aggregate)")
        verify(admin, second_expected, store=2)
        apply(admin, group="Tools", store="2")
        verify(admin, [], group="Tools", store=2)

        # Error and non-CSV success bodies are not downloaded. A following
        # explicit click may retry the same verified applied report.
        pattern = "**/api/v1/reports/export/orders?*"
        downloads = []
        manager.on("download", lambda download: downloads.append(download))

        def failed(route):
            route.fulfill(status=503, content_type="application/json", body='{"detail":"Synthetic export failure"}')

        def non_csv(route):
            route.fulfill(status=200, content_type="application/json", body='{"unexpected":"Not CSV"}')

        for handler, message in ((failed, "CSV export failed"), (non_csv, "No file was downloaded")):
            manager.route(pattern, handler)
            try:
                button(manager).click()
                self.expect(manager.locator("#biExportStatus")).to_contain_text(message)
                self.expect(button(manager)).to_be_enabled()
                self.assertEqual(downloads, [])
            finally:
                manager.unroute(pattern, handler)

        # Hold a real HTTP request without substituting response rows. The
        # obsolete response must finish without downloading after switching
        # sections, even when the user returns to Orders before it finishes.
        pending = []
        def hold(route):
            pending.append(route)

        manager.route(pattern, hold)
        try:
            with manager.expect_request(pattern):
                button(manager).click()
            self.expect(button(manager)).to_be_disabled()
            sales = manager.get_by_role("button", name="Export sales CSV", exact=True)
            self.expect(sales).to_be_disabled()
            tab(manager, "Movements")
            self.expect(manager.get_by_role("button", name="Export movements CSV", exact=True)).to_be_disabled()
            self.expect(button(manager)).to_have_count(0)
            tab(manager)
            self.expect(button(manager)).to_be_disabled()
            self.assertEqual(len(pending), 1)
            pending.pop().continue_()
            self.expect(button(manager)).to_be_enabled()
            self.expect(sales).to_be_enabled()
            self.expect(manager.locator("#biExportStatus")).not_to_contain_text("download requested")
            self.assertEqual(downloads, [])
        finally:
            for route in pending:
                route.abort()
            manager.unroute(pattern, hold)
        verify(manager, manager_expected)
        self.assertEqual(len(downloads), 1, "Only the deliberate fresh order CSV was downloaded")

        # A genuinely empty applied date range remains exportable: header only.
        apply(manager, "2098-03-19", "2098-03-19")
        verify(manager, [], "2098-03-19", "2098-03-19")

    def test_bi_procurement_csv_applied_scope_and_recovery(self):
        """S22/A05: purchasing aggregates reconcile with an isolated real CSV download."""
        manager = self.start_role("manager", 1024)
        admin = self.start_role("admin", 390)
        staff = self.start_role("staff", 768)
        farmer = self.start_role("farmer", 360)
        prefix = "QA-PO-CSV-" + secrets.token_hex(5)
        category = prefix + " category"
        day = "2097-04-21"
        first, last = day + "T00:00:00+00:00", day + "T23:59:59+00:00"
        listings, suppliers, pos = [], [], []

        def remove_fixture():
            with sqlite3.connect(self.fixture_db) as db:
                for po_id in pos:
                    db.execute("DELETE FROM pos WHERE id=?", (po_id,))
                for listing_id in listings:
                    db.execute("DELETE FROM listings WHERE id=?", (listing_id,))
                for supplier_id in suppliers:
                    db.execute("DELETE FROM suppliers WHERE id=?", (supplier_id,))
        self.addCleanup(remove_fixture)

        # Distinct recorded units (no conversion), inclusive creation dates,
        # historical inactive records and another store/category distinguish
        # the required current-status aggregate from the operational PO queue.
        with sqlite3.connect(self.fixture_db) as db:
            def listing(store, label, group, unit, active=1):
                lid = db.execute(
                    "INSERT INTO listings(store_id,sku,name,category,unit,price,on_hand,reserved,threshold,active) "
                    "VALUES(?,?,?,?,?,?,?,?,?,?)",
                    (store, prefix + "-" + label, prefix + " " + label, group, unit, 1000, 3, 0, 0, active),
                ).lastrowid
                listings.append(lid)
                return lid

            def supplier(store, label, active=1):
                sid = db.execute(
                    "INSERT INTO suppliers(store_id,name,contact,lead_days,active) VALUES(?,?,?,?,?)",
                    (store, prefix + " " + label, prefix + " private contact", 2, active),
                ).lastrowid
                suppliers.append(sid)
                return sid

            def po(store, sid, lid, status, qty, accepted, created):
                po_id = db.execute(
                    "INSERT INTO pos(store_id,supplier_id,listing_id,qty,cost,received,status,eta,created) "
                    "VALUES(?,?,?,?,?,?,?,?,?)",
                    (store, sid, lid, qty, 123456, accepted, status, "2097-05-01", created),
                ).lastrowid
                pos.append(po_id)

            main = listing(1, "primary", category, "pack")
            historical = listing(1, "inactive", category, "kg", 0)
            tools = listing(1, "other", "Tools", "pc")
            second = listing(2, "second", category, "bag")
            first_supplier = supplier(1, "first")
            old_supplier = supplier(1, "historical", 0)
            second_supplier = supplier(2, "second")
            po(1, first_supplier, main, "Partial", 9, 4, first)
            po(1, old_supplier, historical, "Partial", 6, 2, last)
            po(1, first_supplier, main, "Received", 5, 5, first)
            po(1, first_supplier, tools, "Approved", 20, 0, first)
            po(1, first_supplier, main, "Draft", 99, 0, "2097-04-20T23:59:59+00:00")
            po(2, second_supplier, second, "Approved", 10, 0, last)
            po(2, second_supplier, second, "Partial", 3, 1, first)
            po(2, second_supplier, second, "Received", 71, 71, "2097-04-22T00:00:00+00:00")

        manager_expected = [["Partial", "2", "15", "6", "9"], ["Received", "1", "5", "5", "0"]]
        second_expected = [["Approved", "1", "10", "0", "10"], ["Partial", "1", "3", "1", "2"]]
        aggregate_expected = [
            ["Approved", "1", "10", "0", "10"],
            ["Partial", "3", "18", "7", "11"],
            ["Received", "1", "5", "5", "0"],
        ]
        header = ["Current status", "Purchase orders", "Ordered listing units",
                  "Accepted listing units", "Outstanding listing units"]
        endpoint = "/api/v1/reports/export/procurement"
        pattern = "**" + endpoint + "?*"

        def button(page):
            return page.get_by_role("button", name="Export procurement CSV", exact=True)

        def auth_headers(page):
            return {"Authorization": "Bearer " + page.evaluate("sessionStorage.getItem('agri_token')")}

        def tab(page, label="Purchasing"):
            control = page.get_by_role("group", name="Report sections").get_by_role(
                "button", name=label, exact=True)
            control.click()
            self.expect(control).to_have_attribute("aria-pressed", "true")
            self.no_page_overflow(page)

        def apply(page, group=category, store=None):
            page.locator('#biReportFilters input[name="start"]').fill(day)
            page.locator('#biReportFilters input[name="end"]').fill(day)
            page.locator('#biReportFilters select[name="category"]').select_option(value=group)
            if store is not None:
                page.locator('#biReportFilters select[name="store_id"]').select_option(value=store)
            page.get_by_role("button", name="Apply filters", exact=True).click()
            self.ready(page, "Business intelligence")
            self.expect(page.locator(".bi-scope-bar")).to_contain_text(day + " – " + day)
            self.expect(page.locator(".bi-scope-bar")).to_contain_text(group)

        def verify(page, expected, group=category, store=None):
            tab(page)
            panel = page.locator("#biBreakdown")
            if expected:
                self.expect(panel).to_contain_text(
                    "Units combine recorded listing units without pack or weight conversion")
                details = panel.locator("details")
                if details.get_attribute("open") is None:
                    details.get_by_text("Purchasing source totals", exact=True).click()
                self.expect(details.locator("table")).to_be_visible()
                self.assertEqual([row.locator("td").all_inner_texts()[:5]
                                  for row in details.locator("tbody tr").all()], expected)
            else:
                self.expect(panel).to_contain_text("No matching purchase orders")

            params = {"start": day, "end": day, "category": group}
            if store is not None:
                params["store_id"] = str(store)
            response = page.request.get(self.url + "/api/v1/reports",
                                        headers=auth_headers(page), params=params)
            self.assertEqual(response.status, 200)
            self.assertEqual([
                [x["status"], str(x["count"]), str(x["ordered"]), str(x["received"]),
                 str(x["ordered"] - x["received"])] for x in response.json()["procurement"]
            ], expected)
            self.expect(button(page)).to_be_enabled()
            with page.expect_request(pattern) as sent, page.expect_download() as info:
                button(page).click()
            self.assertEqual(sent.value.method, "GET")
            self.assertEqual(parse_qs(urlsplit(sent.value.url).query), {k: [v] for k, v in params.items()})
            download = info.value
            self.assertEqual(download.suggested_filename, "agrigrow-procurement.csv")
            with open(download.path(), newline="", encoding="utf-8") as source:
                # Exact aggregate-only shape: no supplier/listing identity,
                # contact information, PO IDs, cost, ETA or other private data.
                self.assertEqual(list(csv.reader(source)), [header] + expected)
            self.expect(page.locator("#biExportStatus")).to_contain_text("Procurement CSV download requested")

        for page, suffix in ((staff, ""), (farmer, ""), (manager, "?store_id=2")):
            result = page.request.get(self.url + endpoint + suffix, headers=auth_headers(page))
            self.assertEqual(result.status, 403)
        for page in (manager, admin, staff, farmer):
            self.expect(button(page)).to_have_count(0)
        self.expect(staff.locator('#sidebar [data-act="nav:Reports"]')).to_have_count(0)
        self.expect(farmer.locator('[data-act="nav:Reports"]')).to_have_count(0)

        self.go(manager, "Reports", 1024)
        apply(manager)
        self.expect(button(manager)).to_have_count(0)
        tab(manager)
        self.expect(manager.get_by_role("button", name="Open purchase orders", exact=True)).to_be_visible()
        self.expect(manager.locator('#biReportFilters select[name="store_id"]')).to_have_count(0)
        # Unapplied control values must not change report rows or export scope.
        manager.locator('#biReportFilters input[name="start"]').fill("2097-04-22")
        manager.locator('#biReportFilters input[name="end"]').fill("2097-04-22")
        manager.locator('#biReportFilters select[name="category"]').select_option(value="Tools")
        verify(manager, manager_expected)
        # Actual manager-only transaction references use the same applied
        # report population, even with unsubmitted edits in the filter form.
        for width in (390,1024):
            manager.set_viewport_size({"width":width,"height":900})
            with manager.expect_request("**/api/v1/reports/procurement-detail?*") as sent:
                manager.get_by_role("button",name="View purchase orders with status Partial",exact=True).click()
            self.assertEqual(parse_qs(urlsplit(sent.value.url).query),
                             {"start":[day],"end":[day],"category":[category],"status":["Partial"],"limit":["25"]})
            detail=manager.locator("#biPurchaseDetail")
            self.expect(detail).to_contain_text("15 ordered · 6 accepted · 9 outstanding")
            self.expect(detail).to_contain_text(f"PO-{pos[0]:04d}")
            self.expect(detail).to_contain_text(f"PO-{pos[1]:04d}")
            self.expect(detail).not_to_contain_text(f"PO-{pos[6]:04d}")
            self.expect(detail).to_contain_text("pack")
            self.expect(detail).to_contain_text("kg")
            self.expect(detail).not_to_contain_text("123456")
            self.expect(detail.locator("tbody tr")).to_have_count(2)
            self.no_page_overflow(manager)
            detail.get_by_role("button",name="Close detail",exact=True).click()
            self.expect(detail.locator("table")).to_have_count(0)
        self.expect(manager.locator('#biReportFilters select[name="category"]')).to_have_value("Tools")
        self.expect(manager.locator('#biReportFilters input[name="start"]')).to_have_value("2097-04-22")
        self.expect(manager.locator(".bi-scope-bar")).to_contain_text(category)

        self.go(admin, "Reports", 390)
        apply(admin)
        self.expect(admin.locator(".bi-scope-bar")).to_contain_text("All stores (aggregate)")
        store_selector = admin.locator('#biReportFilters select[name="store_id"]')
        store_selector.select_option(value="2")
        verify(admin, aggregate_expected)
        self.expect(store_selector).to_have_value("2")
        self.expect(admin.get_by_role("button", name="Open purchase orders", exact=True)).to_have_count(0)
        self.expect(admin.get_by_role("button",name="View purchase orders with status Partial",exact=True)).to_have_count(0)
        admin.get_by_role("button", name="Apply filters", exact=True).click()
        self.ready(admin, "Business intelligence")
        self.expect(admin.locator(".bi-scope-bar")).not_to_contain_text("All stores (aggregate)")
        verify(admin, second_expected, store=2)
        apply(admin, group="Tools", store="2")
        verify(admin, [], group="Tools", store=2)

        downloads = []
        manager.on("download", lambda download: downloads.append(download))

        def failed(route):
            route.fulfill(status=503, content_type="application/json", body='{"detail":"Synthetic export failure"}')

        def non_csv(route):
            route.fulfill(status=200, content_type="application/json", body='{"unexpected":"Not CSV"}')

        for handler, message in ((failed, "CSV export failed"), (non_csv, "No file was downloaded")):
            manager.route(pattern, handler)
            try:
                button(manager).click()
                self.expect(manager.locator("#biExportStatus")).to_contain_text(message)
                self.expect(button(manager)).to_be_enabled()
                self.assertEqual(downloads, [])
            finally:
                manager.unroute(pattern, handler)

        # An in-flight real request becomes stale after switching sections,
        # including when Purchasing is reopened before the response arrives.
        pending = []

        def hold(route):
            pending.append(route)

        manager.route(pattern, hold)
        try:
            with manager.expect_request(pattern):
                button(manager).click()
            self.expect(button(manager)).to_be_disabled()
            sales = manager.get_by_role("button", name="Export sales CSV", exact=True)
            self.expect(sales).to_be_disabled()
            tab(manager, "Orders")
            self.expect(manager.get_by_role("button", name="Export orders CSV", exact=True)).to_be_disabled()
            self.expect(button(manager)).to_have_count(0)
            tab(manager)
            self.expect(button(manager)).to_be_disabled()
            self.assertEqual(len(pending), 1)
            pending.pop().continue_()
            self.expect(button(manager)).to_be_enabled()
            self.expect(sales).to_be_enabled()
            self.expect(manager.locator("#biExportStatus")).not_to_contain_text("download requested")
            self.assertEqual(downloads, [])
        finally:
            for route in pending:
                route.abort()
            manager.unroute(pattern, hold)
        verify(manager, manager_expected)
        self.assertEqual(len(downloads), 1, "Only the deliberate fresh procurement CSV was downloaded")

    def test_bi_inventory_csv_applied_snapshot_and_recovery(self):
        """S22/A05: current stock export reconciles with authorized inventory, by role."""
        manager = self.start_role("manager", 1024)
        admin = self.start_role("admin", 390)
        staff = self.start_role("staff", 768)
        farmer = self.start_role("farmer", 360)
        prefix = "QA-INV-CSV-" + secrets.token_hex(4)
        category, other = prefix + " category", prefix + " unshared"
        day, next_day = "2097-05-21", "2098-06-22"
        fixtures = []

        def clean():
            with sqlite3.connect(self.fixture_db) as db:
                for lid in fixtures:
                    db.execute("DELETE FROM listings WHERE id=?", (lid,))
        self.addCleanup(clean)
        with sqlite3.connect(self.fixture_db) as db:
            def listing(store, label, group, unit, stock, reserved, threshold, active=1):
                lid = db.execute(
                    "INSERT INTO listings(store_id,sku,name,category,unit,price,on_hand,reserved,threshold,active) "
                    "VALUES(?,?,?,?,?,?,?,?,?,?)",
                    (store, prefix + "-" + label, prefix + " " + label, group,
                     unit, 123456, stock, reserved, threshold, active),
                ).lastrowid
                fixtures.append(lid)
            listing(1, "empty", category, "kg", 4, 4, 1)
            listing(1, 'low, "pack"', category, "pack", 8, 5, 3)
            listing(1, "healthy", category, "bag", 8, 1, 3)
            listing(1, "inactive", category, "piece", 0, 0, 1, 0)
            listing(1, "other", other, "box", 1, 0, 0)
            listing(2, "second", category, "piece", 9, 0, 1)
            listing(2, "inactive second", category, "kg", 3, 3, 1, 0)

        manager_rows = [
            [prefix + " empty", category, "kg", "4", "4", "0", "1", "Out of stock"],
            [prefix + ' low, "pack"', category, "pack", "8", "5", "3", "3", "Low stock"],
            [prefix + " healthy", category, "bag", "8", "1", "7", "3", "In stock"],
        ]
        aggregate, second = [[category, "4", "2", "1"]], [[category, "1", "0", "0"]]
        manager_header = ["Product", "Category", "Unit", "On hand", "Reserved",
                          "Available", "Threshold", "Stock status"]
        admin_header = ["Category", "Active listings", "At/below threshold", "Out of stock"]
        endpoint = "/api/v1/reports/export/inventory"
        pattern = "**" + endpoint + "?*"

        def button(page):
            return page.get_by_role("button", name="Export inventory CSV", exact=True)

        def headers(page):
            return {"Authorization": "Bearer " + page.evaluate("sessionStorage.getItem('agri_token')")}

        def tab(page, label="Inventory"):
            control = page.get_by_role("group", name="Report sections").get_by_role(
                "button", name=label, exact=True)
            control.click()
            self.expect(control).to_have_attribute("aria-pressed", "true")
            self.no_page_overflow(page)

        def apply(page, group=category, store=None, current_day=day):
            page.locator('#biReportFilters input[name="start"]').fill(current_day)
            page.locator('#biReportFilters input[name="end"]').fill(current_day)
            page.locator('#biReportFilters select[name="category"]').select_option(value=group)
            if store is not None:
                page.locator('#biReportFilters select[name="store_id"]').select_option(value=store)
            page.get_by_role("button", name="Apply filters", exact=True).click()
            self.ready(page, "Business intelligence")
            self.expect(page.locator(".bi-scope-bar")).to_contain_text(current_day + " – " + current_day)
            self.expect(page.locator(".bi-scope-bar")).to_contain_text(group)

        def verify_table(page, expected):
            panel = page.locator("#biBreakdown")
            self.expect(panel).to_contain_text("Date filters do not affect current inventory")
            if expected:
                self.expect(panel.locator("table")).to_be_visible()
                self.assertEqual(sorted(row.locator("td").all_inner_texts()
                                        for row in panel.locator("tbody tr").all()), sorted(expected))
            else:
                self.expect(panel).to_contain_text("No active listings in scope")

        def download(page, header, expected, group=category, store=None, current_day=day):
            params = {"start": current_day, "end": current_day, "category": group}
            if store is not None:
                params["store_id"] = str(store)
            response = page.request.get(self.url + "/api/v1/reports",
                                        headers=headers(page), params=params)
            self.assertEqual(response.status, 200)
            inventory = response.json()["inventory"]
            if header == manager_header:
                source_rows = [[x["name"], x["category"], x["unit"], str(x["on_hand"]),
                                str(x["reserved"]), str(x["available"]), str(x["threshold"]),
                                "Out of stock" if x["available"] == 0 else
                                "Low stock" if x["available"] <= x["threshold"] else "In stock"]
                               for x in inventory]
            else:
                groups = {}
                for x in inventory:
                    counts = groups.setdefault(x["category"] or "Uncategorized", [0, 0, 0])
                    counts[0] += 1
                    counts[1] += int(x["available"] <= x["threshold"])
                    counts[2] += int(x["available"] == 0)
                source_rows = [[name, *map(str, counts)] for name, counts in groups.items()]
            self.assertEqual(sorted(source_rows), sorted(expected))
            self.expect(button(page)).to_be_enabled()
            with page.expect_request(pattern) as sent, page.expect_download() as info:
                button(page).click()
            self.assertEqual(sent.value.method, "GET")
            self.assertEqual(parse_qs(urlsplit(sent.value.url).query), {k: [v] for k, v in params.items()})
            result = info.value
            self.assertEqual(result.suggested_filename, "agrigrow-inventory.csv")
            with open(result.path(), newline="", encoding="utf-8") as source:
                rows = list(csv.reader(source))
            self.assertEqual(rows[0], header)
            self.assertEqual(sorted(rows[1:]), sorted(expected))
            self.expect(page.locator("#biExportStatus")).to_contain_text("Inventory CSV download requested")

        self.assertEqual(manager.request.get(self.url + endpoint).status, 401)
        for page, suffix in ((staff, ""), (farmer, ""), (manager, "?store_id=2")):
            self.assertEqual(page.request.get(self.url + endpoint + suffix, headers=headers(page)).status, 403)
        for page in (manager, admin, staff, farmer):
            self.expect(button(page)).to_have_count(0)
        self.expect(staff.locator('#sidebar [data-act="nav:Reports"]')).to_have_count(0)
        self.expect(farmer.locator('[data-act="nav:Reports"]')).to_have_count(0)

        self.go(manager, "Reports", 1024)
        apply(manager)
        self.expect(button(manager)).to_have_count(0)
        tab(manager)
        verify_table(manager, manager_rows)
        self.expect(manager.get_by_role("button", name="Open inventory", exact=True)).to_be_visible()
        self.expect(manager.locator('#biReportFilters select[name="store_id"]')).to_have_count(0)
        self.expect(manager.locator("#biBreakdown")).to_contain_text("Local product search and stock-status refinements are not exported.")
        # Local refinements and unapplied form edits do not change export scope.
        manager.locator("#biInventorySearch").fill("empty")
        manager.locator("#biStockFilter").select_option(value="out")
        self.expect(manager.locator("#biInventoryResult")).to_have_text("1 matching listings")
        manager.locator('#biReportFilters input[name="start"]').fill(next_day)
        manager.locator('#biReportFilters input[name="end"]').fill(next_day)
        manager.locator('#biReportFilters select[name="category"]').select_option(value=other)
        download(manager, manager_header, manager_rows)
        self.expect(manager.locator("#biInventoryResult")).to_have_text("1 matching listings")
        self.expect(manager.locator('#biReportFilters select[name="category"]')).to_have_value(other)
        self.expect(manager.locator('#biReportFilters input[name="start"]')).to_have_value(next_day)
        apply(manager, current_day=next_day)
        verify_table(manager, manager_rows)
        download(manager, manager_header, manager_rows, current_day=next_day)

        self.go(admin, "Reports", 390)
        apply(admin)
        tab(admin)
        verify_table(admin, aggregate)
        self.expect(admin.locator("#biBreakdown")).to_contain_text("Platform CSV contains category-level listing counts only.")
        self.expect(admin.get_by_role("button", name="Open inventory", exact=True)).to_have_count(0)
        self.expect(admin.locator("#biInventorySearch")).to_have_count(0)
        self.expect(admin.locator(".bi-scope-bar")).to_contain_text("All stores (aggregate)")
        store_selector = admin.locator('#biReportFilters select[name="store_id"]')
        store_selector.select_option(value="2")
        download(admin, admin_header, aggregate)
        self.expect(store_selector).to_have_value("2")
        admin.get_by_role("button", name="Apply filters", exact=True).click()
        self.ready(admin, "Business intelligence")
        self.expect(admin.locator(".bi-scope-bar")).not_to_contain_text("All stores (aggregate)")
        verify_table(admin, second)
        download(admin, admin_header, second, store=2)
        apply(admin, group=other, store="2")
        verify_table(admin, [])
        download(admin, admin_header, [], group=other, store=2)

        downloads = []
        manager.on("download", lambda result: downloads.append(result))

        def failed(route):
            route.fulfill(status=503, content_type="application/json", body='{"detail":"Synthetic export failure"}')

        def non_csv(route):
            route.fulfill(status=200, content_type="application/json", body='{"unexpected":"Not CSV"}')

        for handler, message in ((failed, "CSV export failed"), (non_csv, "No file was downloaded")):
            manager.route(pattern, handler)
            try:
                button(manager).click()
                self.expect(manager.locator("#biExportStatus")).to_contain_text(message)
                self.expect(button(manager)).to_be_enabled()
                self.assertEqual(downloads, [])
            finally:
                manager.unroute(pattern, handler)

        pending = []
        def hold(route):
            pending.append(route)

        manager.route(pattern, hold)
        try:
            with manager.expect_request(pattern):
                button(manager).click()
            self.expect(button(manager)).to_be_disabled()
            sales = manager.get_by_role("button", name="Export sales CSV", exact=True)
            self.expect(sales).to_be_disabled()
            tab(manager, "Purchasing")
            self.expect(manager.get_by_role("button", name="Export procurement CSV", exact=True)).to_be_disabled()
            self.expect(button(manager)).to_have_count(0)
            tab(manager)
            self.expect(button(manager)).to_be_disabled()
            self.assertEqual(len(pending), 1)
            pending.pop().continue_()
            self.expect(button(manager)).to_be_enabled()
            self.expect(sales).to_be_enabled()
            self.expect(manager.locator("#biExportStatus")).not_to_contain_text("download requested")
            self.assertEqual(downloads, [])
        finally:
            for route in pending:
                route.abort()
            manager.unroute(pattern, hold)
        download(manager, manager_header, manager_rows, current_day=next_day)
        self.assertEqual(len(downloads), 1, "Only the deliberate fresh inventory CSV was downloaded")

    def test_bi_scoped_report_and_csv_reconciliation(self):
        manager = self.start_role("manager", 1024)
        admin = self.start_role("admin", 390)
        farmer = self.start_role("farmer", 360)

        # All setup calls go to the same isolated loopback app, using
        # actual authorized sessions and ephemeral synthetic credentials.
        def session(p):
            return p.evaluate("sessionStorage.getItem('agri_token')")

        def call(p, path, method="GET", body=None, token=None):
            headers = {"Authorization": "Bearer "+(token or session(p))}
            if method == "POST":
                headers["Idempotency-Key"] = secrets.token_urlsafe(18)
                res = p.request.post(self.url+"/api/v1"+path, headers=headers, data=body)
            else:
                res = p.request.get(self.url+"/api/v1"+path, headers=headers)
            self.assertEqual(res.status, 200, "Disposable setup call: "+path)
            return res.json()

        second_email = "qa-bi-manager@example.invalid"
        second_password = secrets.token_urlsafe(24)
        call(admin, "/admin/users", "POST",
             {"name": "QA second store BI manager", "email": second_email,
              "password": second_password, "role": "manager", "store_id": 2})
        signed = admin.request.post(self.url+"/api/v1/auth/sign-in",
                                    data={"email": second_email, "password": second_password})
        self.assertEqual(signed.status, 200)
        second_token = signed.json()["token"]

        listings = call(farmer, "/listings")
        corn = next(x for x in listings if x["id"] == 1)
        vegetable = next(x for x in listings if x["id"] == 7)
        def complete(listing, quantity, actor, token=None, returned=0):
            order = call(farmer, "/orders", "POST",
                         {"store_id": listing["store_id"],
                          "lines": [{"listing_id": listing["id"], "quantity": quantity,
                                     "expected_unit_price": listing["price"]}],
                          "fulfillment": "Pickup", "payment_method": "Cash",
                          "contact": "Synthetic BI scenario"})
            for op in ("confirm", "prepare", "handover"):
                order = call(actor, f"/orders/{order['id']}/{op}", "POST", {}, token)
            if returned:
                order = call(actor, f"/orders/{order['id']}/return", "POST",
                             {"line_id": order["lines"][0]["id"], "qty": returned,
                              "reason": "Synthetic BI accepted return"}, token)
            self.assertEqual(order["status"], "Completed")
            return order

        one = complete(corn, 2, manager, returned=1)
        two = complete(vegetable, 3, admin, token=second_token)
        day1, day2 = one["completed_at"][:10], two["completed_at"][:10]
        start, end = min(day1, day2), max(day1, day2)
        manager_cents = (one["lines"][0]["qty"]-one["lines"][0]["returned"])*one["lines"][0]["price"]
        second_cents = two["lines"][0]["qty"]*two["lines"][0]["price"]
        receipt_one = call(manager, "/purchase-orders/1/receipts", "POST",
                           {"accepted": 2, "rejected": 0, "lot": "QA-BI", "reason": "Synthetic BI receipt"})
        second_po = call(admin, "/purchase-orders", "POST",
                         {"supplier_id": 3, "listing_id": vegetable["id"], "qty": 9,
                          "cost": 5000, "eta": "2027-02-10"}, token=second_token)
        call(admin, f"/purchase-orders/{second_po['id']}/approve", "POST", {}, token=second_token)
        receipt_two = call(admin, f"/purchase-orders/{second_po['id']}/receipts", "POST",
                           {"accepted": 3, "rejected": 1, "lot": "QA-BI-2", "reason": "Synthetic BI rejected unit"},
                           token=second_token)

        # Compute expected movement summaries independently of the reports
        # endpoint, from the existing scoped stock ledger APIs. This includes
        # real opening/issue/return/receipt movements, uses their own UTC dates,
        # and keeps unlike recorded units in separate groups.
        movement_header = ["Category", "Unit", "Movement type", "Entries",
                           "Inbound units", "Outbound units", "Net change"]
        def movement_ledger(p, token=None):
            entries = []
            for listing in call(p, "/inventory", token=token):
                for movement in call(p, f"/inventory/{listing['id']}/movements", token=token):
                    entries.append((listing, movement))
            return entries

        first_ledger = movement_ledger(manager)
        second_ledger = movement_ledger(admin, second_token)
        for ledger, source, kind, delta in (
            (first_ledger, f"ORD-{one['id']}", "Issue", -2),
            (first_ledger, f"ORD-{one['id']}", "Return", 1),
            (first_ledger, f"REC-{receipt_one['receipt_id']}", "Receipt", 2),
            (second_ledger, f"ORD-{two['id']}", "Issue", -3),
            (second_ledger, f"REC-{receipt_two['receipt_id']}", "Receipt", 3),
        ):
            self.assertEqual([m["delta"] for _, m in ledger if m["source"] == source and m["kind"] == kind], [delta])

        def movement_rows(entries, begin=start, finish=end, category="Seeds"):
            groups = {}
            for listing, movement in entries:
                if not (begin <= movement["created"][:10] <= finish) or (category and listing["category"] != category):
                    continue
                key = (listing["category"], listing["unit"], movement["kind"])
                count, inbound, outbound, net = groups.get(key, (0, 0, 0, 0))
                delta = movement["delta"]
                groups[key] = (count+1, inbound+max(0, delta), outbound+max(0, -delta), net+delta)
            return [list(key)+[str(n) for n in values] for key, values in sorted(groups.items())]

        first_movements = movement_rows(first_ledger)
        second_movements = movement_rows(second_ledger)
        aggregate_movements = movement_rows(first_ledger+second_ledger)
        self.assertTrue(first_movements and second_movements)
        self.assertEqual({row[1] for row in movement_rows(first_ledger+second_ledger, "2000-01-01", "2099-12-31")},
                         {corn["unit"], vegetable["unit"], "20 kg bag"})

        def set_filters(p, width, begin, finish, category="Seeds"):
            self.go(p, "Reports", width)
            p.locator('#biReportFilters input[name="start"]').fill(begin)
            p.locator('#biReportFilters input[name="end"]').fill(finish)
            p.locator('#biReportFilters select[name="category"]').select_option(value=category)
            p.get_by_role("button", name="Apply filters", exact=True).click()
            self.ready(p, "Business intelligence")
            self.expect(p.locator(".bi-scope-bar")).to_contain_text(begin+" – "+finish)
            self.expect(p.locator(".bi-scope-bar")).to_contain_text(category)
        def tab(p, label):
            control = p.get_by_role("group", name="Report sections").get_by_role("button", name=label, exact=True)
            control.click()
            self.expect(control).to_have_attribute("aria-pressed", "true")
            self.no_page_overflow(p)
        def sales_total(p, cents):
            self.expect(p.locator(".bi-metric").filter(has_text="Net sales").locator("strong")).to_have_text(f"₱{cents/100:,.2f}")
        def report_overview(p, days, listing_count, purchase_count):
            # Monthly totals are independently derived from the actual
            # completed-order fixtures (including the accepted return), not
            # from the report API's own aggregate. Keep all values in cents
            # until comparing displayed PHP.
            months = {}
            for day, cents, units in days:
                month = day[:7]
                prior_cents, prior_units = months.get(month, (0, 0))
                months[month] = (prior_cents + cents, prior_units + units)

            metrics = p.locator(".bi-report-metrics")
            self.expect(metrics.locator(".bi-metric")).to_have_count(4)
            for heading, value in (
                ("Inventory report", f"{listing_count:,}"),
                ("Net sales", f"₱{sum(cents for cents, _ in months.values()) / 100:,.2f}"),
                ("Procurement report", f"{purchase_count:,}"),
                ("Supplier performance", "Unavailable"),
            ):
                metric = metrics.locator(".bi-metric").filter(has_text=heading)
                self.expect(metric.locator("strong")).to_have_text(value)
            overview = p.locator(".bi-report-overview")
            self.expect(overview.get_by_role("heading", name="Monthly net sales", exact=True)).to_be_visible()
            self.expect(overview).to_contain_text("Monthly procurement values unavailable")
            self.expect(overview.get_by_role("heading", name="Seasonal demand outlook", exact=True)).to_be_visible()
            self.expect(overview).to_contain_text("Unavailable")
            self.expect(p.locator("#main")).to_contain_text("PDF export unavailable")
            self.expect(p.get_by_role("button", name="Export PDF", exact=True)).to_have_count(0)
            if not months:
                self.expect(overview.locator(".bi-month-chart")).to_have_count(0)
                self.expect(overview.locator(".bi-month-table tbody tr")).to_have_count(0)
                return

            chart = overview.locator(".bi-month-chart")
            self.expect(chart).to_be_visible()
            visible_months = sorted(months.items())[-6:]
            self.expect(chart.locator(".bi-month-label")).to_have_text(
                [month for month, _ in visible_months])
            self.expect(chart.locator(".bi-month-amount")).to_have_text(
                [f"₱{cents / 100:,.2f}" for _, (cents, _) in visible_months])
            details = overview.locator(".bi-month-table")
            summary = details.locator("summary")
            self.expect(summary).to_contain_text("Monthly source totals")
            if details.get_attribute("open") is None:
                summary.click()
            self.expect(details.locator("table")).to_be_visible()
            actual_rows = [row.locator("td").all_inner_texts()
                           for row in details.locator("tbody tr").all()]
            self.assertEqual(actual_rows, [
                [month, f"₱{cents / 100:,.2f}", f"{units:,}"]
                for month, (cents, units) in sorted(months.items())
            ])

        def export(p):
            with p.expect_download() as info:
                p.get_by_role("button", name="Export sales CSV", exact=True).click()
            download = info.value
            self.assertEqual(download.suggested_filename, "agrigrow-sales.csv")
            with open(download.path(), newline="", encoding="utf-8") as source:
                return list(csv.reader(source))

        def assert_movements(p, expected):
            tab(p, "Movements")
            table_rows = p.locator("#biBreakdown tbody tr")
            self.expect(p.locator("#biBreakdown")).to_contain_text("Stock movements")
            if expected:
                self.expect(table_rows).to_have_count(len(expected))
                rendered = []
                is_manager = p == manager
                for row, expected_row in zip(table_rows.all(), expected):
                    cells = row.locator("td").all_inner_texts()
                    self.assertEqual(len(cells), 8 if is_manager else 7)
                    rendered.append(cells[:3]+[str(int(n.strip().replace(",", "").replace("−", "-"))) for n in cells[3:7]])
                    view = row.get_by_role("button", name="View stock movements for "+" · ".join(expected_row[:3]), exact=True)
                    if is_manager:
                        self.expect(view).to_be_visible()
                        self.expect(view).to_have_text("View entries")
                    else:
                        self.expect(view).to_have_count(0)
                self.assertEqual(rendered, expected)
            else:
                self.expect(p.locator("#biBreakdown")).to_contain_text("No matching stock movements")
            # Aggregate views must not expose source IDs or ledger reasons.
            self.expect(p.locator("#biBreakdown")).not_to_contain_text("Synthetic BI")
            button = p.get_by_role("button", name="Export movements CSV", exact=True)
            self.expect(button).to_be_enabled()
            with p.expect_download() as info:
                button.click()
            download = info.value
            self.assertEqual(download.suggested_filename, "agrigrow-movements.csv")
            with open(download.path(), newline="", encoding="utf-8") as source:
                self.assertEqual(list(csv.reader(source)), [movement_header]+expected)

        set_filters(manager, 1024, start, end)
        self.expect(manager.locator(".bi-scope-bar")).to_contain_text("Your store")
        self.expect(manager.locator('#biReportFilters select[name="store_id"]')).to_have_count(0)
        sales_total(manager, manager_cents)
        manager_days = [(day1, manager_cents, 1)]
        second_days = [(day2, second_cents, 3)]
        report_overview(manager, manager_days, 2, 1)
        # Render the same applied report at desktop, tablet and mobile
        # widths; chart/table overflow belongs to its own container.
        for width in (1440, 768, 390, 1024):
            manager.set_viewport_size({"width": width, "height": 900})
            report_overview(manager, manager_days, 2, 1)
            self.no_page_overflow(manager)
        manager.get_by_role("button", name="View breakdown for Inventory report", exact=True).click()
        self.expect(manager.locator('#biBreakdown h2')).to_have_text("Inventory position")
        self.expect(manager.locator('.bi-tab[data-act="bi-tab:inventory"]')).to_have_attribute("aria-pressed", "true")
        report_overview(manager, manager_days, 2, 1)
        manager.get_by_role("button", name="View breakdown for Net sales", exact=True).click()
        self.expect(manager.locator('#biBreakdown h2')).to_have_text("Daily net sales")
        expected_manager_csv = [["Date", "Net sales PHP", "Units"], [day1, f"{manager_cents/100:.2f}", "1"]]
        self.expect(manager.locator("#biBreakdown tbody tr")).to_have_count(1)
        self.expect(manager.locator("#biBreakdown tbody tr")).to_contain_text(f"₱{manager_cents/100:,.2f}")
        self.assertEqual(export(manager), expected_manager_csv)

        # Drill-through is a fresh manager-scoped GET, bound to the applied
        # category even when the visible filter control has an unsaved edit.
        manager.locator('#biReportFilters select[name="category"]').select_option(value="Tools")
        for width in (390, 1024):
            manager.set_viewport_size({"width": width, "height": 900})
            manager.get_by_role("button", name="View sales lines for "+day1, exact=True).click()
            detail = manager.locator("#biSalesDetail")
            self.expect(detail).to_contain_text("Reconciled to selected daily total")
            self.expect(detail).to_contain_text(f"ORD-{one['id']:04d}")
            self.expect(detail).to_contain_text(f"₱{manager_cents/100:,.2f}")
            self.expect(detail).not_to_contain_text(f"ORD-{two['id']:04d}")
            self.expect(detail).not_to_contain_text("Synthetic BI scenario")
            self.expect(detail.locator("tbody tr")).to_have_count(1)
            self.no_page_overflow(manager)
            detail.get_by_role("button", name="Close detail", exact=True).click()
            self.expect(detail.locator("table")).to_have_count(0)
        manager.locator('#biReportFilters select[name="category"]').select_option(value="Seeds")

        # Tab switches retain unapplied form values, while the export
        # continues to use the applied (explicitly displayed) filters.
        manager.locator('#biReportFilters select[name="category"]').select_option(value="Tools")
        tab(manager, "Orders")
        self.expect(manager.locator('#biReportFilters select[name="category"]')).to_have_value("Tools")
        self.expect(manager.locator(".bi-scope-bar")).to_contain_text("Seeds")
        report_overview(manager, manager_days, 2, 1)
        self.expect(manager.locator("#biBreakdown")).to_contain_text("Denominator: 1 matching orders")
        manager.locator("#biBreakdown details").get_by_text("Order status source totals", exact=True).click()
        for width in (390,1024):
            manager.set_viewport_size({"width":width,"height":900})
            with manager.expect_request("**/api/v1/reports/order-detail?*") as sent:
                manager.get_by_role("button",name="View orders with status Completed",exact=True).click()
            self.assertEqual(parse_qs(urlsplit(sent.value.url).query),
                             {"start":[start],"end":[end],"category":["Seeds"],"status":["Completed"],"limit":["25"]})
            detail=manager.locator("#biOrderDetail")
            self.expect(detail).to_contain_text(f"ORD-{one['id']:04d}")
            self.expect(detail).not_to_contain_text(f"ORD-{two['id']:04d}")
            self.expect(detail).not_to_contain_text("Synthetic BI scenario")
            self.expect(detail.locator("tbody tr")).to_have_count(1)
            self.no_page_overflow(manager)
            detail.get_by_role("button",name="Close detail",exact=True).click()
            self.expect(detail.locator("table")).to_have_count(0)
        self.assertEqual(export(manager), expected_manager_csv)
        assert_movements(manager, first_movements)
        self.expect(manager.locator('#biReportFilters select[name="category"]')).to_have_value("Tools")
        self.expect(manager.locator(".bi-scope-bar")).to_contain_text("Seeds")
        # The actual receipt/issue ledger fixtures reconcile with the selected
        # group. The unapplied category edit cannot alter drill-through scope.
        group = ["Seeds", corn["unit"], "Issue"]
        expected_issue = [(listing, movement) for listing, movement in first_ledger
                          if listing["category"] == group[0] and listing["unit"] == group[1]
                          and movement["kind"] == group[2] and start <= movement["created"][:10] <= end]
        # The shared browser fixture may contain earlier ledger entries in
        # the same group and day. Reconcile the whole group, not just this
        # test's own issue; separately prove our scenario's issue is present.
        expected_issue.sort(key=lambda pair: pair[1]["id"], reverse=True)
        own_issue = [(listing, movement) for listing, movement in expected_issue
                     if movement["source"] == f"ORD-{one['id']}"]
        self.assertEqual(len(own_issue), 1)
        self.assertEqual(own_issue[0][1]["delta"], -2)
        movement_count = len(expected_issue)
        inbound = sum(max(0, movement["delta"]) for _, movement in expected_issue)
        outbound = sum(max(0, -movement["delta"]) for _, movement in expected_issue)
        movement_page = expected_issue[:25]
        self.assertIn(own_issue[0], movement_page)
        expected_items = [{"id":movement["id"],"store_id":1,
                           "listing_id":listing["id"],"sku":listing["sku"],
                           "date":movement["created"][:10],"category":group[0],
                           "unit":group[1],"kind":group[2],"delta":movement["delta"]}
                          for listing, movement in movement_page]
        expected_cells = [[f"MOV-{movement['id']:04d}",movement["created"][:10],listing["sku"],
                           group[2],group[1],("+" if movement["delta"]>0 else "")+f"{movement['delta']:,}"]
                          for listing, movement in movement_page]
        for width in (390, 1024):
            manager.set_viewport_size({"width": width, "height": 900})
            with manager.expect_response(lambda r: "/api/v1/reports/movement-detail?" in r.url) as received:
                manager.get_by_role("button", name="View stock movements for "+" · ".join(group), exact=True).click()
            response = received.value
            self.assertEqual(response.status, 200)
            self.assertEqual(parse_qs(urlsplit(response.url).query),
                             {"start":[start],"end":[end],"category":["Seeds"],
                              "group_category":[group[0]],"unit":[group[1]],"kind":[group[2]],"limit":["25"]})
            payload = response.json()
            self.assertEqual(payload["store_id"], 1)
            self.assertEqual([payload[k] for k in ("count", "inbound", "outbound", "net")],
                             [movement_count, inbound, outbound, inbound-outbound])
            self.assertEqual(payload["items"], expected_items)
            self.assertIsNone(payload["before_id"])
            self.assertEqual(payload["next_before_id"], expected_items[-1]["id"] if movement_count > 25 else None)
            detail = manager.locator("#biMovementDetail")
            self.expect(detail).to_contain_text(f"{len(movement_page):,} references on this page · {movement_count:,} current matching movements")
            net_label = f"{inbound-outbound:,}".replace("-", "[-−]")
            self.expect(detail).to_contain_text(re.compile(f"{inbound:,} inbound · {outbound:,} outbound · {net_label} net"))
            self.expect(detail.locator("tbody tr")).to_have_count(len(movement_page))
            detail_rows = detail.locator("tbody tr").all()
            self.assertEqual([[cell.replace("−", "-") for cell in row.locator("td").all_inner_texts()]
                              for row in detail_rows], expected_cells)
            self.expect(detail).not_to_contain_text("Synthetic BI scenario")
            for _, movement in movement_page:
                self.expect(detail).not_to_contain_text(movement["source"])
            self.expect(detail).not_to_contain_text(vegetable["sku"])
            self.no_page_overflow(manager)
            detail.get_by_role("button",name="Close detail",exact=True).click()
            self.expect(detail.locator("table")).to_have_count(0)
        self.expect(manager.locator('#biReportFilters select[name="category"]')).to_have_value("Tools")
        manager.locator('#biReportFilters select[name="category"]').select_option(value="Seeds")

        tab(manager, "Inventory")
        self.expect(manager.locator("#biBreakdown tbody tr")).to_have_count(2)
        self.expect(manager.locator("#biBreakdown")).not_to_contain_text(vegetable["name"])
        manager.locator("#biInventorySearch").fill(corn["name"])
        self.expect(manager.locator("#biInventoryResult")).to_have_text("1 matching listings")
        self.expect(manager.locator("#biBreakdown tbody tr")).to_have_count(1)
        tab(manager, "Purchasing")
        self.expect(manager.locator("#biBreakdown tbody tr")).to_have_count(1)
        row = manager.locator("#biBreakdown tbody tr")
        self.expect(row).to_contain_text("Partial")
        self.assertEqual(row.locator("td").all_inner_texts(), ["Partial", "1", "50", "2", "48", "View purchase orders"])
        self.expect(row.get_by_role("button", name="View purchase orders with status Partial", exact=True)).to_be_visible()

        set_filters(admin, 390, start, end)
        store_filter = admin.locator('#biReportFilters select[name="store_id"]')
        self.expect(store_filter).to_be_visible()
        self.expect(store_filter).to_have_value("")
        self.expect(store_filter.locator('option[value=""]')).to_have_text("All stores (aggregate)")
        store_names = {str(store["id"]): store["name"] for store in call(admin, "/admin/stores")}
        for store_id in ("1", "2"):
            self.expect(store_filter.locator(f'option[value="{store_id}"]')).to_contain_text(store_names[store_id])
        self.expect(admin.locator(".bi-scope-bar")).to_contain_text("All stores (aggregate)")
        sales_total(admin, manager_cents+second_cents)
        report_overview(admin, manager_days + second_days, 3, 2)
        combined = {}
        for day, cents, qty in ((day1, manager_cents, 1), (day2, second_cents, 3)):
            prior = combined.get(day, (0, 0))
            combined[day] = (prior[0]+cents, prior[1]+qty)
        expected_admin_csv = [["Date", "Net sales PHP", "Units"]]+[
            [day, f"{totals[0]/100:.2f}", str(totals[1])] for day, totals in sorted(combined.items())]
        self.assertEqual(export(admin), expected_admin_csv)
        tab(admin, "Orders")
        self.expect(admin.locator("#biBreakdown")).to_contain_text("Denominator: 2 matching orders")
        tab(admin, "Inventory")
        self.assertEqual(admin.locator("#biBreakdown tbody tr").locator("td").all_inner_texts()[0:2], ["Seeds", "3"])
        self.expect(admin.locator("#biBreakdown")).not_to_contain_text(vegetable["name"])
        self.expect(admin.get_by_role("button", name="Open inventory", exact=True)).to_have_count(0)

        # Selecting another store is only a draft filter until Apply. Both tab
        # changes and CSV must continue using the last applied scope.
        store_filter.select_option(value="1")
        assert_movements(admin, aggregate_movements)
        tab(admin, "Sales")
        self.expect(store_filter).to_have_value("1")
        self.expect(admin.locator(".bi-scope-bar")).to_contain_text("All stores (aggregate)")
        sales_total(admin, manager_cents+second_cents)
        report_overview(admin, manager_days + second_days, 3, 2)
        self.assertEqual(export(admin), expected_admin_csv)
        admin.get_by_role("button", name="Apply filters", exact=True).click()
        self.ready(admin, "Business intelligence")
        self.expect(admin.locator(".bi-scope-bar")).to_contain_text(store_names["1"])
        self.expect(admin.locator(".bi-scope-bar")).not_to_contain_text("All stores (aggregate)")
        self.expect(admin.locator(".bi-scope-bar")).to_contain_text(start+" – "+end)
        self.expect(admin.locator(".bi-scope-bar")).to_contain_text("Seeds")
        sales_total(admin, manager_cents)
        report_overview(admin, manager_days, 2, 1)
        self.assertEqual(export(admin), expected_manager_csv)
        tab(admin, "Orders")
        self.expect(admin.locator("#biBreakdown")).to_contain_text("Denominator: 1 matching orders")
        tab(admin, "Inventory")
        self.assertEqual(admin.locator("#biBreakdown tbody tr").locator("td").all_inner_texts(), ["Seeds", "2", "1", "0"])
        tab(admin, "Purchasing")
        self.assertEqual(admin.locator("#biBreakdown tbody tr").locator("td").all_inner_texts(), ["Partial", "1", "50", "2", "48"])
        self.expect(admin.get_by_role("button", name="View purchase orders with status Partial", exact=True)).to_have_count(0)
        assert_movements(admin, first_movements)

        store_filter.select_option(value="2")
        assert_movements(admin, first_movements)
        tab(admin, "Orders")
        self.expect(store_filter).to_have_value("2")
        self.expect(admin.locator(".bi-scope-bar")).to_contain_text(store_names["1"])
        self.assertEqual(export(admin), expected_manager_csv)
        admin.get_by_role("button", name="Apply filters", exact=True).click()
        self.ready(admin, "Business intelligence")
        self.expect(admin.locator(".bi-scope-bar")).to_contain_text(store_names["2"])
        self.expect(admin.locator(".bi-scope-bar")).not_to_contain_text(store_names["1"])
        sales_total(admin, second_cents)
        report_overview(admin, second_days, 1, 1)
        expected_second_csv = [["Date", "Net sales PHP", "Units"], [day2, f"{second_cents/100:.2f}", "3"]]
        self.assertEqual(export(admin), expected_second_csv)
        self.expect(admin.locator("#biBreakdown")).to_contain_text("Denominator: 1 matching orders")
        tab(admin, "Inventory")
        self.assertEqual(admin.locator("#biBreakdown tbody tr").locator("td").all_inner_texts(), ["Seeds", "1", "0", "0"])
        tab(admin, "Purchasing")
        self.assertEqual(admin.locator("#biBreakdown tbody tr").locator("td").all_inner_texts(), ["Partial", "1", "9", "3", "6"])
        assert_movements(admin, second_movements)
        # Quick date presets preserve store/category. All dates on this second
        # store still reconcile to the only completed sales fixture there.
        admin.get_by_role("button", name="All dates", exact=True).click()
        self.ready(admin, "Business intelligence")
        self.expect(store_filter).to_have_value("2")
        self.expect(admin.locator(".bi-scope-bar")).to_contain_text(store_names["2"])
        self.expect(admin.locator(".bi-scope-bar")).to_contain_text("All recorded dates")
        self.expect(admin.locator(".bi-scope-bar")).to_contain_text("Seeds")
        sales_total(admin, second_cents)
        self.assertEqual(export(admin), expected_second_csv)
        assert_movements(admin, movement_rows(second_ledger, "2000-01-01", "2099-12-31"))

        # A deliberately invalid range does not replace the applied report.
        manager.locator('#biReportFilters input[name="start"]').fill("2099-12-31")
        manager.get_by_role("button", name="Apply filters", exact=True).click()
        self.expect(manager.locator("#biFilterError")).to_contain_text("Start date must be on or before")
        sales_total(manager, manager_cents)
        set_filters(manager, 1024, "2000-01-01", "2000-01-01")
        tab(manager, "Sales")
        self.expect(manager.locator("#biBreakdown")).to_contain_text("No completed sales data")
        sales_total(manager, 0)
        report_overview(manager, [], 2, 0)
        self.assertEqual(export(manager), [["Date", "Net sales PHP", "Units"]])
        assert_movements(manager, [])
        tab(manager, "Inventory")
        self.expect(manager.locator("#biBreakdown tbody tr")).to_have_count(2)

        def fail_export(route):
            route.fulfill(status=503, content_type="application/json", body='{"detail":"Synthetic export failure"}')
        manager.route("**/api/v1/reports/export?*", fail_export)
        manager.get_by_role("button", name="Export sales CSV", exact=True).click()
        self.expect(manager.locator("#biExportStatus")).to_contain_text("CSV export failed")
        self.expect(manager.get_by_role("button", name="Export sales CSV", exact=True)).to_be_enabled()
        manager.unroute("**/api/v1/reports/export?*", fail_export)
        self.assertEqual(export(manager), [["Date", "Net sales PHP", "Units"]])
        set_filters(manager, 1024, start, end, "Tools")
        assert_movements(manager, movement_rows(first_ledger, category="Tools"))
        self.no_page_overflow(manager)

        # A separate, synthetic day exercises actual server-side keyset
        # paging on the disposable database. Create historical rows only, not
        # operational orders or stock movements; remove even after failure.
        paging_day = "2083-07-14"
        stamp = paging_day + "T12:00:00+00:00"
        prefix = "QA-SALES-PAGE-" + secrets.token_hex(4)
        inserted_orders, expected_lines = [], []

        def clean_paging():
            with sqlite3.connect(self.fixture_db) as db:
                for oid in inserted_orders:
                    db.execute("DELETE FROM order_lines WHERE order_id=?", (oid,))
                    db.execute("DELETE FROM orders WHERE id=?", (oid,))
        self.addCleanup(clean_paging)
        with sqlite3.connect(self.fixture_db) as db:
            farmer_id = db.execute("SELECT id FROM users WHERE role='farmer' ORDER BY id LIMIT 1").fetchone()[0]
            for index in range(33):
                sid, listing = (2, vegetable) if index == 31 else (1, corn)
                if index == 32:
                    lid, name, sku, unit = db.execute("SELECT id,name,sku,unit FROM listings WHERE store_id=1 AND category='Tools' ORDER BY id LIMIT 1").fetchone()
                    listing = {"id":lid,"name":name,"sku":sku,"unit":unit}
                qty, returned, price = 1+index%4, index%2, 10000+17*index
                oid = db.execute(
                    "INSERT INTO orders(store_id,farmer_id,status,fulfillment,payment_method,payment_status,contact,address,total,created,updated,completed_at,notes) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (sid, farmer_id, "Completed", "Pickup", "Cash", "Unpaid", prefix+" contact", "",
                     qty*price, stamp, stamp, stamp, "")).lastrowid
                inserted_orders.append(oid)
                line_id = db.execute(
                    "INSERT INTO order_lines(order_id,listing_id,name,sku,unit,qty,price,returned) VALUES(?,?,?,?,?,?,?,?)",
                    (oid, listing["id"], listing["name"], listing["sku"], listing["unit"], qty, price, returned)).lastrowid
                if index < 31:
                    expected_lines.append({"order_id":oid,"store_id":1,"date":paging_day,"line_id":line_id,
                                           "listing_id":corn["id"],"name":corn["name"],"sku":corn["sku"],"unit":corn["unit"],
                                           "category":"Seeds","qty":qty,"returned":returned,"price":price})
        expected_lines.reverse()
        expected_units = sum(row["qty"]-row["returned"] for row in expected_lines)
        expected_sales = sum((row["qty"]-row["returned"])*row["price"] for row in expected_lines)
        set_filters(manager, 1024, paging_day, paging_day)
        tab(manager, "Sales")
        sales_total(manager, expected_sales)
        # Unapplied draft still cannot alter the selected report or pages.
        manager.locator('#biReportFilters select[name="category"]').select_option(value="Tools")
        detail = manager.locator("#biSalesDetail")
        def verify_sales_page(action, rows, before, next_before):
            with manager.expect_response(lambda r: "/api/v1/reports/sales-detail-page?" in r.url) as received:
                action.click()
            response = received.value
            expected_query = {"date":[paging_day],"category":["Seeds"],"limit":["25"]}
            if before is not None:
                expected_query["before_id"] = [str(before)]
            self.assertEqual(parse_qs(urlsplit(response.url).query), expected_query)
            self.assertEqual(response.status, 200)
            self.assertEqual(response.json(), {"date":paging_day,"category":"Seeds","store_id":1,"count":31,
                                               "sales":expected_sales,"units":expected_units,"limit":25,
                                               "before_id":before,"items":rows,"next_before_id":next_before})
            self.expect(detail).to_contain_text(f"{len(rows)} lines on this page · 31 current matching lines")
            label = "Current matching daily total" if next_before is not None else "Visited pages reconcile to selected daily total"
            self.expect(detail).to_contain_text(label)
            self.expect(detail).to_contain_text(f"₱{expected_sales/100:,.2f} · {expected_units:,} net listing units")
            page_cents = sum((row["qty"]-row["returned"])*row["price"] for row in rows)
            page_units = sum(row["qty"]-row["returned"] for row in rows)
            self.expect(detail).to_contain_text(f"This page: ₱{page_cents/100:,.2f} · {page_units:,} net listing units")
            self.expect(detail.locator("tbody tr")).to_have_count(len(rows))
            cells = [[f"ORD-{row['order_id']:04d}",str(row["line_id"]),row["name"]+" · "+row["sku"],
                      row["category"],row["unit"],str(row["qty"]),str(row["returned"]),
                      str(row["qty"]-row["returned"]),f"₱{row['price']/100:,.2f}",
                      f"₱{(row['qty']-row['returned'])*row['price']/100:,.2f}"] for row in rows]
            self.assertEqual([row.locator("td").all_inner_texts() for row in detail.locator("tbody tr").all()],cells)
            self.expect(detail).not_to_contain_text(prefix+" contact")
            self.expect(detail).not_to_contain_text(vegetable["sku"])
            self.no_page_overflow(manager)
        cursor = expected_lines[24]["line_id"]
        verify_sales_page(manager.get_by_role("button",name="View sales lines for "+paging_day,exact=True), expected_lines[:25],None,cursor)
        manager.set_viewport_size({"width":390,"height":900})
        verify_sales_page(detail.get_by_role("button",name="Older sales lines",exact=True), expected_lines[25:],cursor,None)
        self.expect(detail.get_by_role("button",name="Older sales lines",exact=True)).to_have_count(0)
        verify_sales_page(detail.get_by_role("button",name="Newest sales lines",exact=True), expected_lines[:25],None,cursor)
        self.expect(manager.locator('#biReportFilters select[name="category"]')).to_have_value("Tools")
        detail.get_by_role("button",name="Close detail",exact=True).click()
        self.expect(detail.locator("table")).to_have_count(0)

    def test_bi_invalid_core_report_fails_closed_and_movement_failure_is_independent(self):
        manager = self.start_role("manager", 1024)
        staff = self.start_role("staff", 768)
        farmer = self.start_role("farmer", 390)

        # Unauthorized roles cannot call the real report or export APIs; the
        # manager's authenticated store scope must not be replaced by a query.
        for page, endpoint in (
            (staff, "/reports"),
            (staff, "/reports/export"),
            (farmer, "/reports"),
            (farmer, "/reports/export/movements"),
            (manager, "/reports?store_id=2"),
            (manager, "/reports/export?store_id=2"),
        ):
            session = page.evaluate("sessionStorage.getItem('agri_token')")
            result = page.request.get(self.url + "/api/v1" + endpoint,
                                      headers={"Authorization": "Bearer " + session})
            self.assertEqual(result.status, 403, "Reports scope denied: " + endpoint)
        self.expect(staff.locator('#sidebar [data-act="nav:Reports"]')).to_have_count(0)
        self.expect(farmer.locator('[data-act="nav:Reports"]')).to_have_count(0)

        self.go(manager, "Reports", 1024)
        self.ready(manager, "Business intelligence")
        self.expect(manager.locator(".bi-report-metrics")).to_be_visible()
        expected_amount = manager.locator(".bi-report-metrics .bi-metric").filter(
            has_text="Net sales").locator("strong").inner_text()
        pattern = "**/api/v1/reports?*"

        def wrong_sales(route):
            result = route.fetch().json()
            result["sales"] += 1
            route.fulfill(json=result)

        def missing_stock(route):
            result = route.fetch().json()
            del result["inventory"]
            route.fulfill(json=result)

        for handler in (wrong_sales, missing_stock):
            manager.route(pattern, handler)
            try:
                manager.get_by_role("button", name="Refresh", exact=True).click()
                error = manager.locator("#main .workspace-error")
                self.expect(error).to_contain_text("The report response contains invalid or unreconciled totals")
                self.expect(manager.locator(".bi-report-metrics")).to_have_count(0)
                self.expect(manager.locator(".bi-report-overview")).to_have_count(0)
                self.expect(manager.locator("#biBreakdown")).to_have_count(0)
                self.expect(manager.get_by_role("button", name="Export sales CSV", exact=True)).to_have_count(0)
                self.expect(manager.get_by_role("button", name="Export movements CSV", exact=True)).to_have_count(0)
            finally:
                manager.unroute(pattern, handler)
            manager.get_by_role("button", name="Retry", exact=True).click()
            self.ready(manager, "Business intelligence")
            self.expect(manager.locator(".bi-report-metrics .bi-metric").filter(
                has_text="Net sales").locator("strong")).to_have_text(expected_amount)

        def missing_movements(route):
            result = route.fetch().json()
            del result["movements"]
            route.fulfill(json=result)

        manager.route(pattern, missing_movements)
        try:
            manager.get_by_role("button", name="Refresh", exact=True).click()
            self.ready(manager, "Business intelligence")
            self.expect(manager.locator(".bi-report-metrics .bi-metric").filter(
                has_text="Net sales").locator("strong")).to_have_text(expected_amount)
            self.expect(manager.locator(".bi-report-overview")).to_be_visible()
            self.expect(manager.get_by_role("button", name="Export sales CSV", exact=True)).to_be_enabled()
            manager.get_by_role("group", name="Report sections").get_by_role(
                "button", name="Movements", exact=True).click()
            self.expect(manager.locator("#biBreakdown")).to_contain_text("Movement data unavailable")
            self.expect(manager.get_by_role("button", name="Export movements CSV", exact=True)).to_have_count(0)
        finally:
            manager.unroute(pattern, missing_movements)
        manager.get_by_role("button", name="Refresh", exact=True).click()
        self.ready(manager, "Business intelligence")
        self.expect(manager.locator("#biBreakdown")).not_to_contain_text("Movement data unavailable")
        self.expect(manager.get_by_role("button", name="Export movements CSV", exact=True)).to_be_enabled()
        self.expect(manager.locator(".bi-report-metrics .bi-metric").filter(
            has_text="Net sales").locator("strong")).to_have_text(expected_amount)

    def test_notification_mark_all_requires_verified_recipient_snapshot(self):
        # Only the disposable browser database is seeded. Every mutation
        # below runs the genuine recipient-scoped HTTP endpoint; intercepted
        # replies model transport/contract failures after a real commit.
        admin = self.start_role("admin", 390)
        admin_headers = {"Authorization": "Bearer " + admin.evaluate("sessionStorage.getItem('agri_token')")}
        suffix = secrets.token_hex(6)
        users = []

        def clean():
            with sqlite3.connect(self.fixture_db) as db:
                for uid, _, _ in users:
                    db.execute("DELETE FROM notifications WHERE user_id=?", (uid,))
                    db.execute("DELETE FROM sessions WHERE user_id=?", (uid,))
                    db.execute("DELETE FROM audit WHERE entity='User' AND ref=?", (uid,))
                    db.execute("DELETE FROM users WHERE id=?", (uid,))

        self.addCleanup(clean)
        for label in ("own", "other"):
            email = f"qa-c04-{label}-{suffix}@example.invalid"
            credential = secrets.token_urlsafe(24)
            response = admin.request.post(self.url + "/api/v1/admin/users", headers=admin_headers,
                data={"name": f"QA C04 {label} {suffix}", "email": email,
                      "password": credential, "role": "farmer", "store_id": None})
            self.assertEqual(response.status, 200)
            users.append((response.json()["id"], email, credential))
        own_id, own_email, own_password = users[0]
        other_id, other_email, other_password = users[1]

        def add_notice(uid, label, read=0):
            with sqlite3.connect(self.fixture_db) as db:
                return db.execute("INSERT INTO notifications(user_id,message,created,read) VALUES(?,?,?,?)",
                    (uid, f"QA C04 {suffix} {label}", "2026-12-20T09:00:00+00:00", read)).lastrowid

        first = add_notice(own_id, "original unread")
        second = add_notice(own_id, "second unread")
        prior_read = add_notice(own_id, "original read", 1)
        foreign = add_notice(other_id, "other recipient unread")
        other_signin = admin.request.post(self.url + "/api/v1/auth/sign-in",
            data={"email": other_email, "password": other_password})
        self.assertEqual(other_signin.status, 200)
        other_headers = {"Authorization": "Bearer " + other_signin.json()["token"]}

        farmer = self.browser.new_page(viewport={"width": 390, "height": 900})
        self.addCleanup(farmer.close)
        errors = []
        farmer.on("pageerror", lambda error: errors.append(str(error)))
        self.addCleanup(lambda: self.assertEqual(errors, [], "Uncaught browser errors"))
        farmer.goto(self.url + "/#/sign-in")
        farmer.get_by_label("Email address", exact=True).fill(own_email)
        farmer.locator('#loginform input[name="password"]').fill(own_password)
        farmer.get_by_role("button", name="Sign in", exact=True).click()
        self.ready(farmer, "Browse farm supplies")
        own_headers = {"Authorization": "Bearer " + farmer.evaluate("sessionStorage.getItem('agri_token')")}

        def actual_rows(headers):
            response = farmer.request.get(self.url + "/api/v1/notifications", headers=headers)
            self.assertEqual(response.status, 200)
            return response.json()

        def badge(count=None):
            indicators = farmer.locator("[data-notice-badge]")
            self.expect(indicators).to_have_count(2)
            for indicator in indicators.all():
                self.expect(indicator).to_have_attribute("data-state", "unknown" if count is None else "ready")
                if count is None:
                    self.assertIsNone(indicator.get_attribute("data-count"))
                else:
                    self.expect(indicator).to_have_attribute("data-count", str(count))

        def explicit_refresh():
            farmer.locator('[data-act="notice-refresh"]').click()
            self.ready(farmer, "Notifications")

        def unconfirmed():
            status = farmer.locator("#noticeStatus")
            self.expect(status).to_contain_text("Read status could not be confirmed")
            # No broad mutation may be reissued until a deliberate, valid
            # inbox refresh, regardless of how many rows are displayed.
            mark = farmer.locator('[data-act="read"]')
            self.assertTrue(mark.count() == 0 or not mark.is_visible() or mark.is_disabled())
            refresh = farmer.locator('[data-act="notice-refresh"]')
            self.expect(refresh).to_be_enabled()
            self.expect(refresh).to_be_focused()

        self.go(farmer, "Notifications", 390)
        badge(2)
        self.expect(farmer.locator("#noticeCount")).to_have_text("2 unread · 3 total")
        filters = farmer.get_by_role("group", name="Filter notifications")
        filters.get_by_role("button", name="Unread", exact=True).click()
        self.expect(farmer.locator("#noticeList .notification-unread")).to_have_count(2)

        calls, inserted, served, recovery_reads = [], [], [], []
        variant = ["bad-receipt"]
        alter_read = [None]
        read_pattern = "**/api/v1/notifications/read"
        inbox_pattern = "**/api/v1/notifications"

        def committed_mark(route):
            with sqlite3.connect(self.fixture_db) as db:
                old_unread = db.execute("SELECT id FROM notifications WHERE user_id=? AND read=0 ORDER BY id DESC",
                                        (own_id,)).fetchone()[0]
            calls.append(variant[0])
            self.assertEqual(route.request.method, "POST")
            response = route.fetch()
            self.assertEqual(response.status, 200)
            self.assertEqual(response.json(), {"ok": True})
            # Arriving after the server transaction: this is genuinely new,
            # not a forged success or a fake live notification.
            inserted.append(add_notice(own_id, f"arrived after {variant[0]}"))
            if variant[0] == "bad-receipt":
                route.fulfill(response=response, json={"ok": True, "unexpected": True})
            else:
                alter_read[0] = (variant[0], old_unread)
                route.fulfill(response=response)

        def readback(route):
            recovery_reads.append(route.request.method)
            response = route.fetch()
            self.assertEqual(response.status, 200)
            rows = response.json()
            if alter_read[0]:
                scenario, old_unread = alter_read[0]
                alter_read[0] = None
                served.append(scenario)
                if scenario == "missing":
                    # Even a previously read row belongs to the baseline.
                    rows = [n for n in rows if n["id"] != prior_read]
                elif scenario == "changed":
                    rows = [{**n, "message": "QA changed immutable identity"} if n["id"] == first else n
                            for n in rows]
                elif scenario == "old-unread":
                    rows = [{**n, "read": 0} if n["id"] == old_unread else n for n in rows]
                route.fulfill(response=response, json=rows)
            else:
                route.fulfill(response=response)

        farmer.route(read_pattern, committed_mark)
        farmer.route(inbox_pattern, readback)
        try:
            for index, scenario in enumerate(("bad-receipt", "missing", "changed", "old-unread", "good"), 1):
                variant[0] = scenario
                farmer.get_by_role("button", name="Mark all read", exact=True).click()
                if scenario != "good":
                    unconfirmed()
                    badge(2 if scenario == "old-unread" else None)
                    if scenario in ("missing", "changed"):
                        self.expect(farmer.get_by_role("heading", name="Inbox unavailable", exact=True)).to_be_visible()
                        self.expect(farmer.locator("#noticeList")).to_have_count(0)
                    elif scenario == "old-unread":
                        self.expect(farmer.locator("#noticeList .notification-unread")).to_have_count(2)
                    # The action guard must also reject a stale/programmatic
                    # dispatch even if the original hidden button is re-enabled.
                    farmer.evaluate('async () => { await action("read"); }')
                    self.assertEqual(len(calls), index)
                    # The actual server committed precisely once. The newly
                    # arriving event must remain unread until a later explicit
                    # user-selected mark-all operation.
                    actual = {n["id"]: n["read"] for n in actual_rows(own_headers)}
                    self.assertEqual(actual[inserted[-1]], 0)
                    self.assertTrue(all(read == 1 for uid, read in actual.items() if uid != inserted[-1]))
                    if scenario == "bad-receipt":
                        # Away from the inbox, a pending read review must use
                        # identity-preserving legacy readback, not a count
                        # that would silently settle the uncertain update.
                        # Navigating back to the inbox may then reconcile it.
                        summary_pattern = "**/api/v1/notifications/summary"
                        unexpected_summaries = []
                        def monitor_pending_summary(route):
                            unexpected_summaries.append(route.request.method)
                            route.continue_()

                        farmer.route(summary_pattern, monitor_pending_summary)
                        try:
                            prior_reads = len(recovery_reads)
                            self.go(farmer, "Account", 390)
                            badge(1)
                            self.assertEqual(recovery_reads[prior_reads:], ["GET"])
                            self.assertEqual(unexpected_summaries, [])
                            farmer.evaluate('async () => { await action("read"); }')
                            self.assertEqual(len(calls), index)
                            self.go(farmer, "Notifications", 390)
                            self.expect(farmer.locator("#noticeStatus")).to_contain_text("Read status could not be confirmed")
                            self.assertEqual(unexpected_summaries, [])
                        finally:
                            farmer.unroute(summary_pattern, monitor_pending_summary)
                    explicit_refresh()
                    badge(1)
                    self.expect(farmer.get_by_role("button", name="Mark all read", exact=True)).to_be_enabled()
                else:
                    status = farmer.locator("#noticeStatus")
                    self.expect(status).to_contain_text("unread")
                    self.expect(status).not_to_contain_text("could not be confirmed")
                    badge(1)
                    self.expect(farmer.locator("#noticeList .notification-unread")).to_have_count(1)
                    self.expect(farmer.locator("#noticeList")).to_contain_text("arrived after good")
                self.expect(filters.get_by_role("button", name="Unread", exact=True)).to_have_attribute("aria-pressed", "true")
                self.assertEqual(len(calls), index)
                self.assertEqual([(n["id"], n["read"]) for n in actual_rows(other_headers)], [(foreign, 0)])
                self.expect(farmer.locator("#main")).not_to_contain_text("other recipient unread")
        finally:
            farmer.unroute(inbox_pattern, readback)
            farmer.unroute(read_pattern, committed_mark)

        self.assertEqual(calls, ["bad-receipt", "missing", "changed", "old-unread", "good"])
        self.assertEqual(served, ["missing", "changed", "old-unread", "good"])
        # Independent database reads establish that all existing notifications
        # were updated by the real endpoint and only the final concurrent
        # notice (plus the unrelated recipient's) was still unread.
        with sqlite3.connect(self.fixture_db) as db:
            own = dict(db.execute("SELECT id,read FROM notifications WHERE user_id=?", (own_id,)).fetchall())
            self.assertEqual(set(own), {first, second, prior_read, *inserted})
            self.assertEqual({uid for uid, read in own.items() if read == 0}, {inserted[-1]})
            self.assertEqual(db.execute("SELECT id,read FROM notifications WHERE user_id=?", (other_id,)).fetchall(),
                             [(foreign, 0)])
            # Prove a navigation badge remains bounded for a large persisted
            # inbox; only the independent aggregate, not its message rows,
            # should be transported when the account page is opened.
            db.executemany("INSERT INTO notifications(user_id,message,created,read) VALUES(?,?,?,0)",
                [(own_id, f"QA C04 {suffix} large inbox {i}", "2026-12-20T09:00:00+00:00")
                 for i in range(105)])
            total, unread = db.execute("SELECT COUNT(*), SUM(CASE WHEN read=0 THEN 1 ELSE 0 END) "
                "FROM notifications WHERE user_id=?", (own_id,)).fetchone()

        summary_pattern = "**/api/v1/notifications/summary"
        summaries, legacy_gets = [], []

        def monitor_summary(route):
            response = route.fetch()
            self.assertEqual(route.request.method, "GET")
            self.assertEqual(response.status, 200)
            summaries.append(response.json())
            route.fulfill(response=response)

        def monitor_legacy(route):
            legacy_gets.append(route.request.method)
            route.continue_()

        farmer.route(summary_pattern, monitor_summary)
        farmer.route(inbox_pattern, monitor_legacy)
        try:
            self.go(farmer, "Account", 390)
            badge(unread)
            self.assertEqual(summaries, [{"user_id": own_id, "total": total, "unread": unread}])
            self.assertEqual(legacy_gets, [], "Navigation must not retrieve notification message rows")
            for indicator in farmer.locator("[data-notice-badge]").all():
                self.expect(indicator).to_have_text("99+")
            for button in farmer.locator('button[data-act="nav:Notifications"]').all():
                self.expect(button).to_have_attribute("aria-label", f"Notifications ({unread} unread)")
                self.expect(button).not_to_contain_text(suffix)
        finally:
            farmer.unroute(summary_pattern, monitor_summary)
            farmer.unroute(inbox_pattern, monitor_legacy)
        self.no_page_overflow(farmer)

        # The same >100-row recipient now browses the real bounded API at
        # mobile and desktop widths. Check every page against a separately
        # queried disposable database, not against a mock page fixture.
        page_pattern = "**/api/v1/notifications/page**"
        fetched_pages, legacy_gets = [], []

        def expected_page(mode, before=None):
            with sqlite3.connect(self.fixture_db) as db:
                rows = list(db.execute("SELECT id,message,read FROM notifications WHERE user_id=? ORDER BY id DESC", (own_id,)))
            filtered = [r for r in rows if mode == "all" or r[2] == (0 if mode == "unread" else 1)]
            matching = [r for r in filtered if before is None or r[0] < before]
            return len(rows), sum(r[2] == 0 for r in rows), len(filtered), matching[:25], (
                matching[24][0] if len(matching) > 25 else None)

        def monitor_page(route):
            response = route.fetch()
            self.assertEqual(route.request.method, "GET")
            self.assertEqual(response.status, 200)
            query = parse_qs(urlsplit(route.request.url).query)
            actual = response.json()
            fetched_pages.append((query, actual))
            route.fulfill(response=response)

        def verify_page(mode, before=None):
            self.ready(farmer, "Notifications")
            query, actual = fetched_pages[-1]
            exp_total, exp_unread, exp_count, expected, exp_cursor = expected_page(mode, before)
            expected_query = {"mode": [mode], "limit": ["25"]}
            if before is not None:
                expected_query["before_id"] = [str(before)]
            self.assertEqual(query, expected_query)
            self.assertEqual(set(actual), {"user_id", "total", "unread", "count", "mode", "limit", "before_id", "items", "next_before_id"})
            self.assertEqual((actual["user_id"], actual["total"], actual["unread"], actual["count"], actual["mode"],
                              actual["limit"], actual["before_id"], actual["next_before_id"]),
                             (own_id, exp_total, exp_unread, exp_count, mode, 25, before, exp_cursor))
            self.assertEqual([(n["id"], n["message"], n["read"]) for n in actual["items"]], expected)
            self.assertTrue(all(n["user_id"] == own_id for n in actual["items"]))
            self.expect(farmer.locator("#noticeList .notification-item")).to_have_count(len(expected))
            self.expect(farmer.locator("#noticeList .notice-main strong")).to_have_text([r[1] for r in expected])
            self.expect(farmer.locator("#noticeCount")).to_have_text(f"{exp_unread} unread · {exp_total} total")
            self.expect(farmer.locator("#main").get_by_text(f"{len(expected)} shown · {exp_count} matching", exact=True)).to_be_visible()
            self.expect(farmer.locator("#noticeList")).not_to_contain_text("other recipient unread")
            badge(exp_unread)
            return [r[0] for r in expected], exp_cursor

        farmer.route(page_pattern, monitor_page)
        farmer.route(inbox_pattern, monitor_legacy)
        try:
            self.go(farmer, "Notifications", 390)
            first_page, cursor = verify_page("all")
            observed = first_page[:]
            # Follow every exclusive descending ID cursor; all stored
            # recipient rows are observed once without an unbounded GET.
            while cursor is not None:
                requests_before = len(fetched_pages)
                farmer.locator('[data-act="notice-older"]').click()
                batch, next_cursor = verify_page("all", cursor)
                self.assertEqual(len(fetched_pages), requests_before+1)
                self.assertFalse(set(observed) & set(batch))
                self.assertTrue(all(uid < cursor for uid in batch))
                observed.extend(batch)
                cursor = next_cursor
            with sqlite3.connect(self.fixture_db) as db:
                expected_ids = [r[0] for r in db.execute("SELECT id FROM notifications WHERE user_id=? ORDER BY id DESC", (own_id,))]
            self.assertEqual(observed, expected_ids)
            self.assertGreater(len(observed), 100)
            older = farmer.locator('[data-act="notice-older"]')
            self.assertTrue(older.count() == 0 or not older.is_visible() or older.is_disabled())
            farmer.locator('[data-act="notice-newest"]').click()
            self.assertEqual(verify_page("all")[0], first_page)
            farmer.set_viewport_size({"width": 1024, "height": 900})
            filters = farmer.get_by_role("group", name="Filter notifications")
            filters.get_by_role("button", name="Read", exact=True).click()
            read_ids, read_cursor = verify_page("read")
            self.assertEqual(len(read_ids), total-unread)
            self.assertIsNone(read_cursor)
            self.expect(farmer.locator("#noticeList .notification-unread")).to_have_count(0)
            filters.get_by_role("button", name="Unread", exact=True).click()
            _, unread_cursor = verify_page("unread")
            self.assertIsNotNone(unread_cursor)
            farmer.locator('[data-act="notice-older"]').click()
            verify_page("unread", unread_cursor)
            farmer.locator('[data-act="notice-refresh"]').click()
            verify_page("unread")
            self.assertEqual(legacy_gets, [], "Paging and filtering never require the full private inbox")
            # A partial/filtered view is insufficient to authorize a broad
            # write. Reject a preflight missing a visible identity; after
            # a deliberate verified refresh the real write must operate on
            # the complete authenticated inbox, never on just these 25 rows.
            mark_calls, rejected_preflight = [], []
            visible = fetched_pages[-1][1]["items"][0]["id"]

            def missing_visible_row(route):
                response = route.fetch()
                self.assertEqual(response.status, 200)
                rejected_preflight.append(route.request.method)
                route.fulfill(response=response, json=[n for n in response.json() if n["id"] != visible])

            def monitor_mark(route):
                mark_calls.append(route.request.method)
                route.continue_()

            farmer.route(read_pattern, monitor_mark)
            farmer.route(inbox_pattern, missing_visible_row)
            try:
                farmer.get_by_role("button", name="Mark all read", exact=True).click()
                self.expect(farmer.locator("#noticeStatus")).to_contain_text("No read update was sent")
                badge(None)
                self.expect(farmer.locator('[data-act="notice-refresh"]')).to_be_enabled()
                self.expect(farmer.locator('[data-act="notice-refresh"]')).to_be_focused()
                self.assertEqual(rejected_preflight, ["GET"])
                self.assertEqual(mark_calls, [], "A missing visible identity blocks the broad write")
                self.assertEqual(sum(n["read"] == 0 for n in actual_rows(own_headers)), unread)
            finally:
                farmer.unroute(inbox_pattern, missing_visible_row)
            try:
                explicit_refresh()
                verify_page("unread")
                # Even on a read-only filtered display, unread notices on
                # other pages count toward the explicit all-inbox action.
                filters.get_by_role("button", name="Read", exact=True).click()
                verify_page("read")
                self.expect(farmer.locator("#noticeList .notification-unread")).to_have_count(0)
                farmer.get_by_role("button", name="Mark all read", exact=True).click()
                badge(0)
                self.expect(farmer.locator("#noticeStatus")).to_contain_text("Read status updated")
                self.assertEqual(mark_calls, ["POST"])
                self.assertEqual(legacy_gets, ["GET", "GET"], "Complete preflight and independent write readback are required")
                after = actual_rows(own_headers)
                self.assertEqual(len(after), total)
                self.assertTrue(all(n["read"] == 1 for n in after))
                self.assertEqual([(n["id"], n["read"]) for n in actual_rows(other_headers)], [(foreign, 0)])
            finally:
                farmer.unroute(read_pattern, monitor_mark)
        finally:
            farmer.unroute(page_pattern, monitor_page)
            farmer.unroute(inbox_pattern, monitor_legacy)
        self.no_page_overflow(farmer)

    def test_shared_account_recovery_and_private_notifications(self):
        admin = self.start_role("admin", 390)
        manager = self.start_role("manager", 1024)
        staff = self.start_role("staff", 768)
        suffix = secrets.token_hex(6)
        email = f"qa-shared-{suffix}@example.invalid"
        other_email = f"qa-shared-other-{suffix}@example.invalid"
        credential, replacement, other_credential = (secrets.token_urlsafe(24) for _ in range(3))
        name, other_name = "QA shared farmer", "QA other shared farmer"

        # Create only isolated synthetic accounts. Generate inbox events by
        # submitting real orders and advancing their existing workflow, not by
        # inserting notification rows or mocking successful responses.
        def session(p):
            return p.evaluate("sessionStorage.getItem('agri_token')")

        def api(p, path, method="GET", data=None, bearer=None, expected=200):
            headers = {"Authorization": "Bearer "+(bearer or session(p))}
            if method == "POST":
                headers["Idempotency-Key"] = secrets.token_urlsafe(18)
                result = p.request.post(self.url+"/api/v1"+path, headers=headers, data=data)
            else:
                result = p.request.get(self.url+"/api/v1"+path, headers=headers)
            self.assertEqual(result.status, expected, "Disposable shared-workflow API call: "+path)
            return result.json()

        def notice_badges(p, count=None, state="ready"):
            # Both navigation copies must reflect one recipient-scoped
            # snapshot, even when one layout is currently hidden.
            buttons = p.locator('button[data-act="nav:Notifications"]')
            self.expect(buttons).to_have_count(2)
            self.assertTrue(any(buttons.nth(i).is_visible() for i in range(2)))
            for i in range(2):
                button = buttons.nth(i)
                badge = button.locator("[data-notice-badge]")
                self.expect(badge).to_have_attribute("data-state", state)
                if state == "ready":
                    self.expect(badge).to_have_attribute("data-count", str(count))
                    self.expect(button).to_have_attribute("aria-label", f"Notifications ({count} unread)")
                    if count:
                        self.expect(badge).to_have_text(str(count) if count <= 99 else "99+")
                        if button.is_visible():
                            self.expect(badge).to_be_visible()
                    else:
                        self.expect(badge).to_be_hidden()
                else:
                    self.assertIsNone(badge.get_attribute("data-count"))
                    if state == "unknown":
                        self.expect(badge).to_have_text("?")
                        self.expect(button).to_have_attribute(
                            "aria-label", "Notifications (unread count unavailable)")
                        if button.is_visible():
                            self.expect(badge).to_be_visible()
                    else:
                        self.expect(button).to_have_attribute("aria-label", "Notifications")
                        self.expect(badge).to_be_hidden()

        for full_name, address, password in ((name, email, credential), (other_name, other_email, other_credential)):
            api(admin, "/admin/users", "POST", {"name": full_name, "email": address,
                "password": password, "role": "farmer", "store_id": None})

        def login_page(width):
            p = self.browser.new_page(viewport={"width": width, "height": 900})
            self.addCleanup(p.close)
            errors = []
            p.on("pageerror", lambda error: errors.append(str(error)))
            self.addCleanup(lambda: self.assertEqual(errors, [], "Uncaught browser errors"))
            p.goto(self.url + "/#/sign-in")
            self.expect(p.get_by_role("heading", name="Sign in", exact=True)).to_be_visible()
            self.no_page_overflow(p)
            return p

        def signin(p, address, password, accepted=True):
            p.get_by_label("Email address", exact=True).fill(address)
            p.locator('#loginform input[name="password"]').fill(password)
            p.get_by_role("button", name="Sign in", exact=True).click()
            if accepted:
                self.ready(p, "Browse farm supplies")
            else:
                self.expect(p.locator("#loginerror")).to_have_text("Invalid credentials")
                self.expect(p.get_by_role("button", name="Sign in", exact=True)).to_be_enabled()
                self.assertIsNone(session(p))

        farmer = login_page(360)
        self.expect(farmer.get_by_role("button", name="Forgot password?", exact=True)).to_be_visible()
        farmer.get_by_role("button", name="Forgot password?", exact=True).click()
        self.expect(farmer.get_by_role("heading", name="Reset your password", exact=True)).to_be_visible()
        self.expect(farmer.locator("#recoveryMain")).to_be_focused()
        self.expect(farmer.locator("#recoveryMain")).to_contain_text("No recovery email can be sent")
        self.expect(farmer.locator("#recoveryMain form")).to_have_count(0)
        self.no_page_overflow(farmer)
        farmer.get_by_role("button", name="Back to sign in", exact=True).click()
        self.expect(farmer.get_by_role("heading", name="Sign in", exact=True)).to_be_visible()

        # Check the password visibility affordance and the rejected credential
        # path. Inspect actual pending control state in the intercepted request
        # before allowing the genuine sign-in endpoint to respond.
        password_input = farmer.locator('#loginform input[name="password"]')
        farmer.get_by_label("Email address", exact=True).fill(email)
        password_input.fill("Synthetic rejected credential")
        visibility = farmer.get_by_role("button", name="Toggle password visibility")
        visibility.click()
        self.expect(password_input).to_have_attribute("type", "text")
        self.expect(visibility).to_have_attribute("aria-pressed", "true")
        visibility.click()
        self.expect(password_input).to_have_attribute("type", "password")
        pending = []
        sign_pattern = "**/api/v1/auth/sign-in"
        def inspect_signin(route):
            pending.append(farmer.evaluate("""() => ({
              sign: document.querySelector('#loginform button[type=submit]').disabled,
              forgot: document.querySelector('[data-act=\"forgot-password\"]').disabled,
              demos: [...document.querySelectorAll('[data-act^=\"demo:\"]')].every(el => el.disabled),
              status: document.querySelector('#loginStatus').textContent
            })"""))
            route.continue_()
        farmer.route(sign_pattern, inspect_signin)
        signin(farmer, email, "Synthetic rejected credential", accepted=False)
        self.assertEqual(len(pending), 1)
        self.assertTrue(all(pending[0][control] for control in ("sign", "forgot", "demos")))
        self.assertIn("Signing in", pending[0]["status"])
        signin(farmer, email, credential)
        self.assertEqual(len(pending), 2)
        farmer.unroute(sign_pattern, inspect_signin)
        second_session = login_page(390)
        signin(second_session, email, credential)
        other = login_page(360)
        signin(other, other_email, other_credential)
        # Newly created independent accounts begin with a confirmed zero,
        # never a count copied from a different signed-in account.
        for p in (farmer, other, second_session):
            notice_badges(p, 0)
        self.go(farmer, "Account", 360)
        self.ready(farmer, "Account settings")
        notice_badges(farmer, 0)
        self.expect(farmer.locator(".account-facts")).to_contain_text(email)
        self.expect(farmer.locator(".account-profile")).to_contain_text(name)
        self.expect(farmer.locator(".account-facts")).to_contain_text("Farmer")
        self.expect(farmer.locator(".account-facts")).not_to_contain_text(other_email)
        self.expect(farmer.locator(".account-facts")).not_to_contain_text(credential)
        old_token, second_token = session(farmer), session(second_session)
        self.assertNotEqual(old_token, second_token)

        listing = next(x for x in api(farmer, "/listings") if x["store_id"] == 1 and x["available"] >= 2)
        def order_for(p):
            order = api(p, "/orders", "POST", {"store_id": 1,
                "lines": [{"listing_id": listing["id"], "quantity": 1,
                           "expected_unit_price": listing["price"]}],
                "fulfillment": "Pickup", "payment_method": "Cash", "contact": "Synthetic shared QA"})
            api(manager, f"/orders/{order['id']}/confirm", "POST", {})
            api(manager, f"/orders/{order['id']}/cancel", "POST", {"reason": "Synthetic shared QA cancellation"})
            return f"ORD-{order['id']:04d}"
        own_ref, other_ref = order_for(farmer), order_for(other)
        self.assertNotEqual(own_ref, other_ref)

        # A normal navigation refresh obtains only the genuine aggregate,
        # not the full private message list. Unavailable or malformed counts
        # cannot block the workspace, expose a foreign count, fall back to a
        # full-list request or retain a misleading previous count.
        self.go(farmer, "Browse", 360)
        notice_badges(farmer, 3)
        self.no_page_overflow(farmer)
        pattern = "**/api/v1/notifications"
        summary_pattern = "**/api/v1/notifications/summary"
        badge_gets, legacy_badge_gets = [], []
        variant = ["unavailable"]

        def intercept_badge_get(route):
            badge_gets.append(route.request.method)
            if variant[0] == "unavailable":
                route.fulfill(status=503, content_type="application/json",
                              body='{"detail":"Synthetic navigation unread count failure"}')
                return
            response = route.fetch()
            self.assertEqual(response.status, 200)
            actual = response.json()
            self.assertEqual(set(actual), {"user_id", "total", "unread"})
            self.assertEqual((actual["total"], actual["unread"]), (3, 3))
            if variant[0] == "foreign-recipient":
                route.fulfill(response=response, json={**actual, "user_id": actual["user_id"] + 100000})
            elif variant[0] == "impossible-count":
                route.fulfill(response=response, json={**actual, "unread": actual["total"] + 1})
            else:
                route.fulfill(response=response)

        def monitor_legacy_badge(route):
            legacy_badge_gets.append(route.request.method)
            route.continue_()

        farmer.route(summary_pattern, intercept_badge_get)
        farmer.route(pattern, monitor_legacy_badge)
        try:
            for kind, destination in (("unavailable", "Account"), ("foreign-recipient", "Browse"),
                                      ("impossible-count", "Account"), ("valid", "Browse")):
                variant[0] = kind
                self.go(farmer, destination, 360)
                if kind == "valid":
                    notice_badges(farmer, 3)
                else:
                    notice_badges(farmer, state="unknown")
                self.no_page_overflow(farmer)
            self.assertEqual(badge_gets, ["GET"] * 4)
            self.assertEqual(legacy_badge_gets, [])
        finally:
            farmer.unroute(summary_pattern, intercept_badge_get)
            farmer.unroute(pattern, monitor_legacy_badge)

        # The small inbox uses one complete bounded page and shares the
        # aggregate with its navigation badge. Local filters need no extra
        # request; the legacy full-list endpoint is reserved for recovery.
        page_pattern = "**/api/v1/notifications/page**"
        inbox_gets, legacy_gets = [], []
        def monitor_inbox(route):
            inbox_gets.append((route.request.method, parse_qs(urlsplit(route.request.url).query)))
            route.continue_()
        def monitor_inbox_legacy(route):
            legacy_gets.append(route.request.method)
            route.continue_()
        farmer.route(page_pattern, monitor_inbox)
        farmer.route(pattern, monitor_inbox_legacy)
        self.addCleanup(lambda: farmer.unroute(page_pattern, monitor_inbox))
        self.addCleanup(lambda: farmer.unroute(pattern, monitor_inbox_legacy))
        self.go(farmer, "Notifications", 360)
        notice_badges(farmer, 3)
        initial_page_request = [("GET", {"mode": ["all"], "limit": ["25"]})]
        self.assertEqual(inbox_gets, initial_page_request)
        self.assertEqual(legacy_gets, [])
        for button in farmer.locator('button[data-act="nav:Notifications"]').all():
            self.expect(button).not_to_contain_text(own_ref)
            self.expect(button).not_to_contain_text(other_ref)
        notices = farmer.locator("#noticeList .notification-item")
        self.expect(notices).to_have_count(3)
        self.expect(notices.filter(has_text=own_ref)).to_have_count(3)
        self.expect(notices.filter(has_text=other_ref)).to_have_count(0)
        self.expect(farmer.locator("#noticeList .notification-unread")).to_have_count(3)
        filters = farmer.get_by_role("group", name="Filter notifications")
        filters.get_by_role("button", name="Read", exact=True).click()
        self.expect(notices).to_have_count(0)
        self.expect(farmer.locator("#noticeList")).to_contain_text("No read notifications")
        filters.get_by_role("button", name="Unread", exact=True).click()
        self.expect(notices).to_have_count(3)
        notice_badges(farmer, 3)
        self.assertEqual(inbox_gets, initial_page_request)
        self.assertEqual(legacy_gets, [])
        farmer.unroute(page_pattern, monitor_inbox)
        farmer.unroute(pattern, monitor_inbox_legacy)
        notices.first.get_by_role("button", name="View "+own_ref, exact=True).click()
        self.ready(farmer, own_ref)
        self.expect(farmer.locator(".ou-detail-top .pill")).to_have_text("Cancelled")
        notice_badges(farmer, 3)
        self.go(farmer, "Notifications", 360)
        notice_badges(farmer, 3)
        self.expect(filters.get_by_role("button", name="Unread", exact=True)).to_have_attribute("aria-pressed", "true")
        self.expect(notices).to_have_count(3)

        # Reject the entire inbox if the response includes a different recipient,
        # duplicate IDs or an invalid timestamp/read flag. All rows originate
        # from the disposable loopback workflow; the failing GETs alone are
        # intercepted. No mark-read action is allowed on an unverifiable list.
        own_rows = api(farmer, "/notifications")
        other_rows = api(other, "/notifications")
        self.assertTrue(all(row["user_id"] == own_rows[0]["user_id"] for row in own_rows))
        self.assertNotEqual(own_rows[0]["user_id"], other_rows[0]["user_id"])
        self.expect(farmer.locator("#noticeList time").first).to_contain_text("PHT")
        bad_responses = [
            (360, own_rows + [other_rows[0]]),
            (390, own_rows + [own_rows[0]]),
            (768, [{**own_rows[0], "created": "2026-02-30T01:00:00Z"}]),
            (1440, [{**own_rows[0], "read": True}]),
        ]
        for width, invalid in bad_responses:
            farmer.set_viewport_size({"width": width, "height": 900})

            def bad_inbox(route):
                response = route.fetch()
                self.assertEqual(response.status, 200)
                actual = response.json()
                # Retain the real aggregate/cursor envelope but corrupt its
                # rows. The entire response must be rejected, not partially
                # displayed or downgraded to a legacy full-list request.
                route.fulfill(response=response, json={**actual, "items": invalid})

            farmer.route(page_pattern, bad_inbox)
            try:
                farmer.get_by_role("button", name="Refresh inbox", exact=True).focus()
                farmer.keyboard.press("Enter")
                self.ready(farmer, "Notifications")
                self.expect(farmer.get_by_role("heading", name="Inbox unavailable")).to_be_visible()
                self.expect(farmer.get_by_role("button", name="Retry inbox", exact=True)).to_be_focused()
                self.expect(notices).to_have_count(0)
                self.expect(farmer.locator("#noticeCount")).to_have_count(0)
                notice_badges(farmer, state="unknown")
                self.no_page_overflow(farmer)
                self.expect(farmer.get_by_role("button", name="Mark all read", exact=True)).to_have_count(0)
                self.expect(farmer.locator("#main")).not_to_contain_text(other_ref)
            finally:
                farmer.unroute(page_pattern, bad_inbox)
            farmer.keyboard.press("Enter")
            self.ready(farmer, "Notifications")
            self.expect(notices).to_have_count(3)
            notice_badges(farmer, 3)
            self.expect(filters.get_by_role("button", name="Unread", exact=True)).to_have_attribute("aria-pressed", "true")
            self.expect(farmer.get_by_role("button", name="Refresh inbox", exact=True)).to_be_focused()
            self.no_page_overflow(farmer)
        farmer.set_viewport_size({"width": 360, "height": 900})

        # Unavailable service must not fabricate success or remove unread
        # rows. A deliberate verified inbox refresh is required before retrying.
        mark_pattern = "**/api/v1/notifications/read"
        mark_calls = []
        def fail_mark_read(route):
            mark_calls.append(route.request.method)
            # The old positive count is no longer authoritative while a read
            # mutation is pending, before either response is delivered.
            for badge in farmer.locator("[data-notice-badge]").all():
                self.assertIn(badge.get_attribute("data-state"), ("loading", "unknown"))
                self.assertIsNone(badge.get_attribute("data-count"))
            if len(mark_calls) == 1:
                route.fulfill(status=503, content_type="application/json", body='{"detail":"Synthetic notification service failure"}')
            else:
                route.continue_()
        farmer.route(mark_pattern, fail_mark_read)
        mark = farmer.get_by_role("button", name="Mark all read", exact=True)
        mark.click()
        self.expect(farmer.locator("#noticeStatus")).to_contain_text("Read status could not be confirmed")
        notice_badges(farmer, state="unknown")
        self.assertTrue(mark.count() == 0 or not mark.is_visible() or mark.is_disabled())
        refresh = farmer.get_by_role("button", name="Refresh inbox", exact=True)
        self.expect(refresh).to_be_focused()
        self.expect(farmer.locator("#noticeList .notification-unread")).to_have_count(3)
        self.assertEqual([n["read"] for n in api(farmer, "/notifications")], [0, 0, 0])
        self.assertEqual(mark_calls, ["POST"])
        refresh.click()
        self.ready(farmer, "Notifications")
        notice_badges(farmer, 3)
        self.assertEqual(mark_calls, ["POST"])
        self.expect(mark).to_be_enabled()
        mark.click()
        self.expect(farmer.locator("#noticeList")).to_contain_text("No unread notifications")
        notice_badges(farmer, 0)
        self.expect(farmer.get_by_role("button", name="Refresh inbox", exact=True)).to_be_focused()
        self.expect(filters.get_by_role("button", name="Unread", exact=True)).to_have_attribute("aria-pressed", "true")
        self.assertEqual(mark_calls, ["POST", "POST"])
        self.assertEqual([n["read"] for n in api(farmer, "/notifications")], [1, 1, 1])
        farmer.unroute(mark_pattern, fail_mark_read)
        filters.get_by_role("button", name="Read", exact=True).click()
        self.expect(notices).to_have_count(3)
        self.expect(farmer.locator("#noticeList .notification-unread")).to_have_count(0)
        farmer.get_by_role("button", name="Refresh inbox", exact=True).click()
        self.ready(farmer, "Notifications")
        self.expect(filters.get_by_role("button", name="Read", exact=True)).to_have_attribute("aria-pressed", "true")
        self.expect(notices).to_have_count(3)
        notice_badges(farmer, 0)
        self.go(other, "Notifications", 360)
        notice_badges(other, 3)
        self.expect(other.locator("#noticeList .notification-unread")).to_have_count(3)
        self.expect(other.locator("#noticeList")).to_contain_text(other_ref)
        self.expect(other.locator("#noticeList")).not_to_contain_text(own_ref)
        self.assertEqual([n["read"] for n in api(other, "/notifications")], [0, 0, 0])
        for p, width in ((manager, 1024), (staff, 768), (admin, 390)):
            expected_unread = sum(n["read"] == 0 for n in api(p, "/notifications"))
            self.go(p, "Notifications", width)
            notice_badges(p, expected_unread)
            self.expect(p.locator("#noticeList")).not_to_contain_text(own_ref)
            self.expect(p.locator("#noticeList")).not_to_contain_text(other_ref)
            self.go(p, "Account", width)
            notice_badges(p, expected_unread)
            self.expect(p.locator(".account-facts")).not_to_contain_text(email)
            self.no_page_overflow(p)
        self.no_page_overflow(farmer)

        # Verify client mismatch validation, real current-password rejection,
        # successful change, all-session revocation and device sign-out.
        self.go(farmer, "Account", 360)
        notice_badges(farmer, 0)
        farmer.get_by_role("button", name="Change password", exact=True).click()
        modal = farmer.get_by_role("dialog", name="Change password")
        current = modal.get_by_label("Current password", exact=True)
        new = modal.get_by_label("New password", exact=True)
        confirm = modal.get_by_label("Confirm new password", exact=True)
        submit = modal.get_by_role("button", name="Change password", exact=True)
        current.fill(credential)
        new.fill(replacement)
        confirm.fill("Synthetic different password")
        submit.click()
        self.expect(modal.locator("#ferror")).to_have_text("New passwords do not match.")
        current.fill("Synthetic rejected credential")
        confirm.fill(replacement)
        submit.click()
        self.expect(modal.locator("#ferror")).to_have_text("Current password is incorrect.")
        self.expect(submit).to_be_enabled()
        current.fill(credential)
        new.fill(replacement)
        confirm.fill(replacement)
        submit.click()
        self.expect(farmer.get_by_role("heading", name="Sign in", exact=True)).to_be_visible()
        self.expect(farmer.locator("#loginNotice")).to_contain_text("Password changed. Sign in with your new password.")
        self.expect(modal).to_be_hidden()
        self.assertIsNone(session(farmer))
        self.expect(farmer.locator("[data-notice-badge]")).to_have_count(0)
        for old in (old_token, second_token):
            api(farmer, "/me", bearer=old, expected=401)
        # An already-open device loses authorization at its next API call.
        second_session.locator('.farmer-bottom-nav [data-act="nav:Notifications"]').click()
        self.expect(second_session.get_by_role("heading", name="Sign in", exact=True)).to_be_visible()
        self.expect(second_session.locator("#loginNotice")).to_contain_text("Your session is no longer valid")
        self.assertIsNone(session(second_session))
        second_session.reload()
        self.expect(second_session.get_by_role("heading", name="Sign in", exact=True)).to_be_visible()
        signin(farmer, email, credential, accepted=False)
        signin(farmer, email, replacement)
        self.go(farmer, "Notifications", 360)
        self.expect(farmer.locator("#noticeList .notification-unread")).to_have_count(0)
        notice_badges(farmer, 0)
        self.go(farmer, "Account", 360)
        active_token = session(farmer)
        farmer.locator("#main").get_by_role("button", name="Sign out", exact=True).click()
        self.expect(farmer.get_by_role("heading", name="Sign in", exact=True)).to_be_visible()
        self.expect(farmer.locator("#loginNotice")).to_contain_text("Signed out on this device.")
        self.assertIsNone(session(farmer))
        api(farmer, "/me", bearer=active_token, expected=401)
        self.assertFalse(farmer.evaluate("(secret) => Object.values(sessionStorage).some(v => v.includes(secret))", replacement))
        self.no_page_overflow(farmer)

        # A second isolated account exercises a committed password change
        # whose response is lost. Do not retry the credential mutation or
        # claim success; use the real sign-in endpoint to resolve uncertainty.
        self.go(other, "Account", 360)
        other_token = session(other)
        other_replacement = secrets.token_urlsafe(24)
        other.get_by_role("button", name="Change password", exact=True).click()
        other_modal = other.get_by_role("dialog", name="Change password")
        other_modal.get_by_label("Current password", exact=True).fill(other_credential)
        other_modal.get_by_label("New password", exact=True).fill(other_replacement)
        other_modal.get_by_label("Confirm new password", exact=True).fill(other_replacement)
        password_pattern = "**/api/v1/auth/change-password"
        lost_password_responses = []
        def lose_password_response(route):
            lost_password_responses.append(route.fetch().status)
            route.fulfill(status=503, content_type="application/json", body='{"detail":"Synthetic lost password response"}')
        other.route(password_pattern, lose_password_response)
        other_modal.get_by_role("button", name="Change password", exact=True).click()
        self.expect(other.get_by_role("heading", name="Sign in", exact=True)).to_be_visible()
        self.expect(other.locator("#loginNotice")).to_contain_text("Password change could not be confirmed")
        self.assertEqual(lost_password_responses, [200])
        self.assertIsNone(session(other))
        api(other, "/me", bearer=other_token, expected=401)
        other.unroute(password_pattern, lose_password_response)
        signin(other, other_email, other_credential, accepted=False)
        signin(other, other_email, other_replacement)
        self.go(other, "Account", 360)
        other_token = session(other)
        signout_pattern = "**/api/v1/auth/sign-out"
        def lose_signout_response(route):
            route.fulfill(status=503, content_type="application/json", body='{"detail":"Synthetic sign-out failure"}')
        other.route(signout_pattern, lose_signout_response)
        other.locator("#main").get_by_role("button", name="Sign out", exact=True).click()
        self.expect(other.locator("#loginNotice")).to_contain_text("Server sign-out could not be confirmed")
        self.assertIsNone(session(other))
        other.unroute(signout_pattern, lose_signout_response)
        # The unavailable request did not reach the server. Explicitly revoke
        # the captured synthetic test token instead of interpreting local
        # sign-out as evidence of server revocation.
        api(other, "/me", bearer=other_token)
        api(other, "/auth/sign-out", "POST", {}, bearer=other_token)
        api(other, "/me", bearer=other_token, expected=401)

    def test_store_overview_bounded_order_preview_and_global_counts(self):
        # Direct read-model inserts are confined to the disposable SQLite
        # fixture and removed without touching reservation or stock state.
        from datetime import datetime, timezone

        manager = self.start_role("manager", 1440)
        headers = {"Authorization": "Bearer " + manager.evaluate("sessionStorage.getItem('agri_token')")}
        me = manager.request.get(self.url + "/api/v1/me", headers=headers)
        self.assertEqual(me.status, 200)
        store = me.json()["store_id"]
        prefix = "QA-OVERVIEW-" + secrets.token_hex(5)
        stamp = datetime.now(timezone.utc).isoformat()
        priority = ("Submitted", "Confirmed", "Ready", "Completed", "Cancelled")
        ids = []
        own = []
        with sqlite3.connect(self.fixture_db) as db:
            farmer_id = db.execute("SELECT id FROM users WHERE role='farmer' ORDER BY id LIMIT 1").fetchone()[0]
            neighbor = db.execute("SELECT id FROM stores WHERE id<>? ORDER BY id LIMIT 1",
                                  (store,)).fetchone()[0]
            listings = {sid: db.execute("SELECT id FROM listings WHERE store_id=? LIMIT 1",
                                        (sid,)).fetchone()[0] for sid in (store, neighbor)}
            for index, status in enumerate(list(priority[:3]) * 5 + ["Completed", "Cancelled", "Submitted"]):
                sid = store if index < 17 else neighbor
                order_id = db.execute(
                    "INSERT INTO orders(store_id,farmer_id,status,fulfillment,payment_method,"
                    "payment_status,contact,address,total,created,updated,completed_at,notes)"
                    " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (sid, farmer_id, status, "Delivery", "Cash",
                     "Paid" if index % 2 else "Unpaid", prefix + " contact",
                     "Synthetic private destination", 10001, stamp, stamp,
                     stamp if status == "Completed" else None, ""),
                ).lastrowid
                ids.append(order_id)
                if sid == store:
                    own.append(order_id)
                db.execute(
                    "INSERT INTO order_lines(order_id,listing_id,name,sku,unit,qty,price,returned)"
                    " VALUES(?,?,?,?,?,?,?,?)",
                    (order_id, listings[sid], f"{prefix} {index}", f"{prefix}-{index}", "pack", 1, 10001, 0),
                )

        def cleanup():
            with sqlite3.connect(self.fixture_db) as db:
                for oid in ids:
                    db.execute("DELETE FROM order_lines WHERE order_id=?", (oid,))
                    db.execute("DELETE FROM orders WHERE id=?", (oid,))
        self.addCleanup(cleanup)

        # Independently compute expected global counts and ordered preview from
        # the legacy API here in test code. The browser must NEVER request it.
        response = manager.request.get(self.url + "/api/v1/orders", headers=headers)
        self.assertEqual(response.status, 200)
        orders = response.json()
        self.assertTrue(set(own).issubset({o["id"] for o in orders}))
        self.assertNotIn(ids[-1], [o["id"] for o in orders])
        self.assertTrue(all(o["store_id"] == store for o in orders))
        pending = sorted((o for o in orders if o["status"] in priority[:3]),
                         key=lambda o: (priority.index(o["status"]), -o["id"]))
        self.assertGreater(len(pending), 10)
        expected_ids = [o["id"] for o in pending[:5]]
        counts = {status: sum(o["status"] == status for o in pending) for status in priority[:3]}
        path = "/api/v1/orders/queue"
        for role, page in (("manager", manager), ("staff", self.start_role("staff", 390))):
            with self.subTest(role=role):
                observed = []
                def capture(req):
                    parts = urlsplit(req.url)
                    if parts.path.startswith("/api/v1/orders"):
                        observed.append((req.method, parts.path, parse_qs(parts.query, keep_blank_values=True)))
                page.on("request", capture)
                try:
                    with page.expect_response(lambda r: urlsplit(r.url).path == path) as response:
                        page.locator('#main [data-act="reload"]').click()
                    self.assertEqual(response.value.status, 200)
                    self.ready(page, "Store overview")
                    queue = page.locator("#main section").filter(
                        has=page.get_by_role("heading", name="Store order queue", exact=True))
                    metric = page.locator("#main .bi-metric").filter(has=page.get_by_text("Pending orders", exact=True))
                    self.expect(metric.locator("strong")).to_have_text(f"{len(pending):,}")
                    self.expect(queue).to_contain_text(f"Showing 5 of {len(pending):,} pending orders")
                    self.expect(queue).to_contain_text("task priority")
                    for status, label in zip(priority[:3], ("New orders", "To prepare", "Ready for handover")):
                        card = queue.locator(".bi-mini-metrics > div").filter(has=page.get_by_text(label, exact=True))
                        self.expect(card.locator("strong")).to_have_text(f"{counts[status]:,}")
                    rendered = queue.locator('button[data-act^="order:"]').evaluate_all(
                        "(buttons) => buttons.map(button => Number(button.dataset.act.split(':')[1]))")
                    self.assertEqual(rendered, expected_ids)
                    self.expect(queue).not_to_contain_text(f"ORD-{ids[-1]:04d}")
                    self.expect(queue).not_to_contain_text(prefix + " contact")
                    self.expect(queue).not_to_contain_text("Synthetic private destination")
                    self.assertEqual(len(observed), 1, observed)
                    method, source, query = observed[0]
                    self.assertEqual((method, source), ("GET", path))
                    self.assertEqual(query.get("page"), ["1"])
                    self.assertEqual(query.get("status", ["All"]), ["All"])
                    self.assertTrue(set(query).issubset({"status", "search", "start", "end",
                                                         "fulfillment", "payment", "page"}))
                    self.assertTrue(all(query.get(k, [""]) == [""] for k in
                                        ("search", "start", "end", "fulfillment", "payment")))
                    self.no_page_overflow(page)

                    # A forged store or malformed count is not a successful
                    # dashboard; there must be no stale actions or fallback.
                    observed.clear()
                    pattern = re.compile(r"/api/v1/orders/queue(?:\?.*)?$")
                    def invalid_queue(route):
                        payload = route.fetch().json()
                        if role == "manager":
                            payload["store_id"] = neighbor
                        else:
                            payload["counts"]["Ready"] += 1
                        route.fulfill(json=payload)
                    page.route(pattern, invalid_queue)
                    try:
                        with page.expect_response(lambda r: urlsplit(r.url).path == path) as response:
                            page.locator('#main [data-act="reload"]').click()
                        self.assertEqual(response.value.status, 200)
                        self.ready(page, "Store overview")
                        self.expect(queue).to_contain_text("Order queue unavailable")
                        self.expect(metric.locator("strong")).to_have_text("Unavailable")
                        self.expect(queue.locator('button[data-act^="order:"]')).to_have_count(0)
                        self.expect(queue).not_to_contain_text("No pending orders")
                        self.expect(queue.locator(".bi-mini-metrics")).to_have_count(0)
                        self.expect(page.locator("#main .bi-metric").filter(
                            has=page.get_by_text("Active listings", exact=True)).locator("strong")).not_to_have_text("Unavailable")
                        self.assertEqual(len(observed), 1, observed)
                        self.assertEqual(observed[0][0:2], ("GET", path))
                    finally:
                        page.unroute(pattern, invalid_queue)
                    observed.clear()
                    with page.expect_response(lambda r: urlsplit(r.url).path == path) as response:
                        page.locator('#main [data-act="reload"]').click()
                    self.assertEqual(response.value.status, 200)
                    self.ready(page, "Store overview")
                    self.expect(metric.locator("strong")).to_have_text(f"{len(pending):,}")
                    self.expect(queue.locator('button[data-act^="order:"]')).to_have_count(5)
                    self.assertEqual(len(observed), 1, observed)
                    self.assertEqual(observed[0][0:2], ("GET", path))
                    self.no_page_overflow(page)
                finally:
                    page.remove_listener("request", capture)

    def test_manager_overview_operational_queue_and_responsive_layout(self):
        page = self.start_role("manager", 1440)
        headers = {"Authorization": "Bearer " + page.evaluate("sessionStorage.getItem('agri_token')")}
        def get(path):
            response = page.request.get(self.url + "/api/v1" + path, headers=headers)
            self.assertEqual(response.status, 200)
            return response.json()
        # Create one real pending order so the fixture exercises the positive
        # queue even when another browser case has already completed ORD-0004.
        farmer = page.request.post(self.url + "/api/v1/auth/demo-sign-in", data={"role": "farmer"})
        self.assertEqual(farmer.status, 200)
        farmer_headers = {"Authorization": "Bearer " + farmer.json()["token"], "Idempotency-Key": secrets.token_urlsafe(18)}
        products = page.request.get(self.url + "/api/v1/listings", headers=farmer_headers)
        self.assertEqual(products.status, 200)
        item = next(p for p in products.json() if p["store_id"] == 1 and p["available"] > 0)
        placed = page.request.post(self.url + "/api/v1/orders", headers=farmer_headers, data={
            "store_id": 1, "lines": [{"listing_id": item["id"], "quantity": 1,
                                      "expected_unit_price": item["price"]}],
            "fulfillment": "Pickup", "payment_method": "Cash", "contact": "Synthetic overview QA"})
        self.assertEqual(placed.status, 200)
        qa_order_id = placed.json()["id"]
        def cleanup_pending():
            cancelled = page.request.post(self.url + f"/api/v1/orders/{qa_order_id}/cancel", headers={
                **headers, "Idempotency-Key": secrets.token_urlsafe(18)}, data={"reason": "Synthetic QA cleanup"})
            self.assertEqual(cancelled.status, 200)
        self.addCleanup(cleanup_pending)
        page.locator('#main [data-act="reload"]').click()
        orders = get("/orders")
        pending = {o["id"] for o in orders if o["status"] in ("Submitted", "Confirmed", "Ready")}
        terminal = {o["id"] for o in orders if o["status"] in ("Completed", "Cancelled")}
        self.assertTrue(terminal, "The disposable fixture contains completed orders")
        self.ready(page, "Store overview")
        queue = page.locator("#main section").filter(has=page.get_by_role("heading", name="Store order queue", exact=True))
        self.expect(queue).to_be_visible()
        rendered = queue.locator('button[data-act^="order:"]').evaluate_all(
            "(buttons) => buttons.map(button => Number(button.dataset.act.split(':')[1]))")
        priority = ("Submitted", "Confirmed", "Ready")
        expected = sorted((o for o in orders if o["id"] in pending),
                          key=lambda o: (priority.index(o["status"]), -o["id"]))
        self.assertEqual(rendered, [o["id"] for o in expected[:5]])
        self.assertFalse(set(rendered) & terminal)
        self.assertIn(qa_order_id, rendered)
        for order_id in terminal:
            self.expect(queue).not_to_contain_text(f"ORD-{order_id:04d}")
        report = get("/reports")
        risk = {r["name"] for r in report["inventory"] if r["available"] <= r["threshold"]}
        stock = page.locator("#main section").filter(has=page.get_by_role("heading", name="Stock risks", exact=True))
        self.expect(stock).to_be_visible()
        for name in risk if len(risk) <= 5 else []:
            self.expect(stock).to_contain_text(name)
        # Operational sections precede analytical trend detail rather than
        # pushing the current actionable queue below the report panels.
        trend = page.get_by_role("heading", name="Net sales trend", exact=True)
        if trend.count():
            self.assertLess(queue.bounding_box()["y"], trend.bounding_box()["y"])
            self.assertLess(stock.bounding_box()["y"], trend.bounding_box()["y"])
        self.expect(page.locator('#sidebar img[src$="agrigrow-logo.svg"]')).to_be_visible()
        self.assertTrue(page.locator('#sidebar img[src$="agrigrow-logo.svg"]').evaluate("img => img.complete && img.naturalWidth > 0"))
        for width in (1024, 768, 390):
            page.set_viewport_size({"width": width, "height": 900})
            self.expect(queue).to_be_visible()
            self.expect(stock).to_be_visible()
            self.no_page_overflow(page)
        if rendered:
            queue.locator(f'[data-act="order:{rendered[0]}"]').click()
            self.ready(page, f"ORD-{rendered[0]:04d}")
            self.go(page, "Overview", 390)
        queue.locator('[data-act="nav:Orders"]').click()
        self.ready(page)
        self.assertEqual(page.evaluate("location.hash"), "#/orders")

    def test_manager_overview_queue_unavailable_and_recovery(self):
        page = self.start_role("manager", 390)
        pattern = re.compile(r"/api/v1/orders/queue(?:\?.*)?$")
        def fail_queue(route):
            route.fulfill(status=503, content_type="application/json", body='{"detail":"Synthetic queue unavailable"}')
        page.route(pattern, fail_queue)
        page.locator('#main [data-act="reload"]').click()
        self.ready(page, "Store overview")
        queue = page.locator("#main section").filter(has=page.get_by_role("heading", name="Store order queue", exact=True))
        self.expect(queue).to_contain_text("Order queue unavailable")
        self.expect(queue.locator('button[data-act^="order:"]')).to_have_count(0)
        self.expect(queue).not_to_contain_text("No pending orders")
        self.no_page_overflow(page)
        page.unroute(pattern, fail_queue)
        page.locator('#main [data-act="reload"]').click()
        self.ready(page, "Store overview")
        self.expect(queue).not_to_contain_text("Order queue unavailable")
        current = page.request.get(self.url + "/api/v1/orders", headers={
            "Authorization": "Bearer " + page.evaluate("sessionStorage.getItem('agri_token')")})
        self.assertEqual(current.status, 200)
        if not any(o["status"] in ("Submitted", "Confirmed", "Ready") for o in current.json()):
            self.expect(queue).to_contain_text("No pending orders")
            self.expect(queue.locator('button[data-act^="order:"]')).to_have_count(0)
        self.no_page_overflow(page)

    def test_manager_workspace_navigation_and_reports(self):
        page = self.start_role("manager", 1440)
        for name in ("Inventory", "Catalog", "Stock alerts", "Orders", "Suppliers",
                     "Purchase orders", "Reports", "Audit", "Adjustment review",
                     "Store settings", "Staff", "Notifications", "Account", "Overview"):
            self.go(page, name, 1440)
        self.go(page, "Reports", 1440)
        page.locator('[data-act="bi-tab:inventory"]').click()
        self.expect(page.locator("#biBreakdown")).to_contain_text("Inventory position")
        self.no_page_overflow(page)
        self.go(page, "Inventory", 1440)
        page.locator('[data-act="mg-stock:1"]').click()
        self.ready(page, "Hybrid corn seeds")
        page.get_by_role("button", name="Adjust stock", exact=True).click()
        self.ready(page, "Adjust stock")
        page.reload()
        self.ready(page, "Hybrid corn seeds")  # reload never initiates a write

    def test_staff_overview_scoped_tasks_and_responsive_navigation(self):
        page = self.start_role("staff", 1440)
        token = page.evaluate("sessionStorage.getItem('agri_token')")
        headers = {"Authorization": "Bearer " + token}

        def get(path):
            response = page.request.get(self.url + "/api/v1" + path, headers=headers)
            self.assertEqual(response.status, 200)
            return response.json()

        # Create positive, real scoped and foreign order fixtures; no fake browser
        # API response is used for the successful operational dashboard.
        farmer = page.request.post(self.url + "/api/v1/auth/demo-sign-in", data={"role": "farmer"})
        self.assertEqual(farmer.status, 200)
        farmer_headers = {"Authorization": "Bearer " + farmer.json()["token"]}
        response = page.request.get(self.url + "/api/v1/listings", headers=farmer_headers)
        self.assertEqual(response.status, 200)
        products = response.json()
        created = []
        for sid in (1, 2):
            item = next(x for x in products if x["store_id"] == sid and x["available"] > 0)
            placed = page.request.post(self.url + "/api/v1/orders",
                headers={**farmer_headers, "Idempotency-Key": secrets.token_urlsafe(18)},
                data={"store_id": sid, "lines": [{"listing_id": item["id"], "quantity": 1,
                                                "expected_unit_price": item["price"]}],
                      "fulfillment": "Pickup", "payment_method": "Cash", "contact": "Synthetic staff overview QA"})
            self.assertEqual(placed.status, 200)
            order_id = placed.json()["id"]
            created.append(order_id)

            def cleanup_pending(id=order_id):
                cancelled = page.request.post(self.url + f"/api/v1/orders/{id}/cancel",
                    headers={**farmer_headers, "Idempotency-Key": secrets.token_urlsafe(18)},
                    data={"reason": "Synthetic QA cleanup"})
                self.assertEqual(cancelled.status, 200)
            self.addCleanup(cleanup_pending)
        # Compare visible task metrics to current, server-scoped source records.
        inventory, orders, pos = get("/inventory"), get("/orders"), get("/purchase-orders")
        self.assertTrue(all(r["store_id"] == 1 for r in inventory + orders + pos))
        self.assertTrue(all("cost" not in p for p in pos))
        active = [x for x in inventory if x["active"] == 1]
        risk = [x for x in active if x["available"] <= x["threshold"]]
        pending = {x["id"] for x in orders if x["status"] in ("Submitted", "Confirmed", "Ready")}
        terminal = {x["id"] for x in orders if x["status"] in ("Completed", "Cancelled")}
        receipt = {p["id"] for p in pos if p["status"] in ("Approved", "Partial")}
        self.assertIn(created[0], pending)
        self.assertNotIn(created[1], pending)
        # Seed PO 0001 is deliberately kept open by the existing suite (the
        # later staff receipt journey depends on its outstanding stock).
        self.assertIn(1, receipt)
        calls = []
        def capture(request):
            if "/api/v1/" in request.url:
                calls.append(urlsplit(request.url).path)
        page.on("request", capture)
        page.locator('#main [data-act="reload"]').click()
        self.ready(page, "Store overview")
        self.assertTrue({"/api/v1/inventory", "/api/v1/orders/queue", "/api/v1/purchase-orders"}.issubset(calls))
        self.assertNotIn("/api/v1/orders", calls)
        self.assertEqual(calls.count("/api/v1/orders/queue"), 1)
        self.assertFalse(any(p.startswith(("/api/v1/reports", "/api/v1/admin", "/api/v1/suppliers")) for p in calls))
        for name, count in (("Active listings", len(active)), ("Low-stock listings", len(risk)),
                            ("Pending orders", len(pending)), ("Open purchase orders", len(receipt))):
            metric = page.locator("#main .bi-metric").filter(
                has=page.get_by_text(name, exact=True))
            self.expect(metric.locator("strong")).to_have_text(f"{count:,}")
        queue = page.locator("#main section").filter(has=page.get_by_role("heading", name="Store order queue", exact=True))
        stock = page.locator("#main section").filter(has=page.get_by_role("heading", name="Stock risks", exact=True))
        procurement = page.locator("#main section").filter(has=page.get_by_role("heading", name="Purchase orders awaiting receipt", exact=True))
        self.expect(queue).to_be_visible()
        self.expect(stock).to_be_visible()
        self.expect(procurement).to_be_visible()
        self.expect(page.locator("#main")).to_contain_text("Your store · AgriGrow Bacolod")
        queue_ids = queue.locator('button[data-act^="order:"]').evaluate_all(
            "(buttons) => buttons.map(button => Number(button.dataset.act.split(':')[1]))")
        priority = ("Submitted", "Confirmed", "Ready")
        expected = sorted((o for o in orders if o["id"] in pending),
                          key=lambda o: (priority.index(o["status"]), -o["id"]))
        self.assertEqual(queue_ids, [o["id"] for o in expected[:5]])
        self.assertIn(created[0], queue_ids)
        self.assertFalse(set(queue_ids) & (terminal | {created[1]}))
        self.expect(queue).not_to_contain_text(f"ORD-{created[1]:04d}")
        self.expect(queue).not_to_contain_text("Synthetic staff overview QA")
        stock_ids = stock.locator('button[data-act^="mg-stock:"]').evaluate_all(
            "(buttons) => buttons.map(button => Number(button.dataset.act.split(':')[1]))")
        self.assertEqual(len(stock_ids), min(5, len(risk)))
        self.assertTrue(set(stock_ids).issubset({x["id"] for x in risk}))
        for listing in risk if len(risk) <= 5 else []:
            self.expect(stock).to_contain_text(listing["name"])
        foreign_listing_ids = {x["id"] for x in products if x["store_id"] == 2}
        self.assertTrue(foreign_listing_ids)
        self.assertTrue(set(stock_ids).isdisjoint(foreign_listing_ids))
        receipt_ids = procurement.locator('button[data-act^="po:"]').evaluate_all(
            "(buttons) => buttons.map(button => Number(button.dataset.act.split(':')[1]))")
        self.assertEqual(len(receipt_ids), min(5, len(receipt)))
        self.assertTrue(set(receipt_ids).issubset(receipt))
        self.assertTrue(receipt_ids)
        for po_id in receipt_ids:
            record = next(x for x in pos if x["id"] == po_id)
            row = procurement.locator("tbody tr").filter(has=page.locator(f'[data-act="po:{po_id}"]'))
            cells = row.get_by_role("cell")
            self.expect(cells.nth(0)).to_have_text(f"PO-{po_id:04d}")
            self.expect(cells.nth(1)).to_have_text(record["product"])
            self.expect(cells.nth(2)).to_have_text(record["eta"])
            self.expect(cells.nth(3)).to_have_text(f"{record['qty'] - record['received']:,}")
            self.expect(cells.nth(4)).to_have_text(record["status"])
        self.expect(procurement).not_to_contain_text(re.compile(r"Unit cost|Purchase cost|₱|PHP", re.I))
        self.expect(page.locator('#main [data-act="newpo"], #main [data-act^="bi-open:"]')).to_have_count(0)
        for width in (1024, 768, 390):
            page.set_viewport_size({"width": width, "height": 900})
            self.expect(queue).to_be_visible()
            self.expect(stock).to_be_visible()
            self.expect(procurement).to_be_visible()
            self.no_page_overflow(page)
        queue.locator(f'[data-act="order:{created[0]}"]').click()
        self.ready(page, f"ORD-{created[0]:04d}")
        self.go(page, "Overview", 390)
        if receipt_ids:
            procurement.locator(f'[data-act="po:{receipt_ids[0]}"]').click()
            self.ready(page, f"PO-{receipt_ids[0]:04d}")
            self.expect(page.locator("#main")).not_to_contain_text("Unit cost")
            self.go(page, "Overview", 390)
        if stock_ids:
            stock.locator(f'[data-act="mg-stock:{stock_ids[0]}"]').click()
            self.ready(page, next(x["name"] for x in risk if x["id"] == stock_ids[0]))
            self.go(page, "Overview", 390)
        stock.locator('[data-act="nav:Stock alerts"]').click()
        self.ready(page)

    def test_staff_overview_independent_source_failure_and_recovery(self):
        page = self.start_role("staff", 390)
        panels = (("inventory", "Stock risks", "Stock data unavailable", "Low-stock listings"),
                  ("orders/queue", "Store order queue", "Order queue unavailable", "Pending orders"),
                  ("purchase-orders", "Purchase orders awaiting receipt", "Purchase order data unavailable", "Open purchase orders"))
        for endpoint, heading, unavailable, metric_name in panels:
            pattern = re.compile(r"/api/v1/" + re.escape(endpoint) + r"(?:\?.*)?$")

            def fail_source(route):
                route.fulfill(status=503, content_type="application/json", body='{"detail":"Synthetic task source unavailable"}')

            page.route(pattern, fail_source)
            try:
                page.locator('#main [data-act="reload"]').click()
                self.ready(page, "Store overview")
                panel = page.locator("#main section").filter(has=page.get_by_role("heading", name=heading, exact=True))
                self.expect(panel).to_contain_text(unavailable)
                metric = page.locator("#main .bi-metric").filter(has=page.get_by_text(metric_name, exact=True))
                self.expect(metric.locator("strong")).to_have_text("Unavailable")
                for _, sibling_heading, sibling_unavailable, sibling_metric in panels:
                    if sibling_heading != heading:
                        sibling = page.locator("#main section").filter(has=page.get_by_role("heading", name=sibling_heading, exact=True))
                        self.expect(sibling).to_be_visible()
                        self.expect(sibling).not_to_contain_text(sibling_unavailable)
                        sibling_metric_card = page.locator("#main .bi-metric").filter(has=page.get_by_text(sibling_metric, exact=True))
                        self.expect(sibling_metric_card.locator("strong")).not_to_have_text("Unavailable")
                self.no_page_overflow(page)
            finally:
                page.unroute(pattern, fail_source)
            page.locator('#main [data-act="reload"]').click()
            self.ready(page, "Store overview")
            self.expect(panel).not_to_contain_text(unavailable)
            self.expect(metric.locator("strong")).not_to_have_text("Unavailable")
            self.no_page_overflow(page)

    def test_staff_tablet_drawer_and_receipt(self):
        page = self.start_role("staff", 768)
        toggle = page.get_by_role("button", name="Open navigation", exact=True)
        toggle.click()
        drawer = page.get_by_role("dialog", name="Workspace navigation")
        self.expect(drawer).to_be_visible()
        close = drawer.get_by_role("button", name="Close navigation")
        self.expect(close).to_be_focused()
        page.keyboard.press("Shift+Tab")
        self.expect(drawer.get_by_role("button", name="Sign out")).to_be_focused()
        page.keyboard.press("Tab")
        self.expect(close).to_be_focused()
        page.keyboard.press("Escape")
        self.expect(toggle).to_be_focused()
        self.expect(drawer).to_have_count(0)
        for name in ("Inventory", "Stock alerts", "Orders", "Purchase orders",
                     "Notifications", "Account"):
            self.go(page, name, 768)
        self.go(page, "Purchase orders", 768)
        self.expect(page.locator('[data-act="newpo"]')).to_have_count(0)
        page.locator('[data-act="po:1"]').click()
        self.ready(page, "PO-0001")
        self.expect(page.locator("#main")).not_to_contain_text("Unit cost")
        page.get_by_role("button", name="Receive", exact=True).click()
        self.ready(page, "Receive goods · PO-0001")
        page.get_by_label("Accepted quantity").fill("1")
        page.get_by_role("button", name="Post receipt", exact=True).click()
        self.ready(page, "Goods receipt recorded")
        receipt_ref = page.locator(".procurement-success h2").inner_text()
        self.assertRegex(receipt_ref, r"^REC-\d+$")
        page.get_by_role("button", name="View purchase order", exact=True).click()
        self.ready(page, "PO-0001")
        self.expect(page.locator("#main tbody tr").filter(has_text=receipt_ref)).to_have_count(1)

    def test_admin_overview_real_aggregate_health_and_store_navigation(self):
        page = self.start_role("admin", 1440)
        main = page.locator("#main")
        self.ready(page, "Platform overview")
        headers = {"Authorization": "Bearer " + page.evaluate("sessionStorage.getItem('agri_token')")}

        def get(path):
            response = page.request.get(self.url + "/api/v1" + path, headers=headers)
            self.assertEqual(response.status, 200)
            return response.json()

        stores = get("/admin/stores")
        report = get("/reports")
        self.assertTrue(stores, "The disposable fixture contains registered stores")
        self.assertEqual(get("/health"), {"status": "ok", "database": "sqlite"})
        calls = []
        page.on("request", lambda r: calls.append(urlsplit(r.url)))
        main.locator('[data-act="reload"]').click()
        self.ready(page, "Platform overview")
        paths = [url.path for url in calls]
        for endpoint in ("/health", "/admin/stores", "/reports"):
            self.assertIn("/api/v1" + endpoint, paths)
        self.assertNotIn("/api/v1/admin/users", paths)
        request = next(url for url in calls if url.path == "/api/v1/reports")
        self.assertNotIn("store_id", parse_qs(request.query))
        self.expect(main.locator(".bi-scope-bar")).to_contain_text("All stores (aggregate)")
        self.expect(main.locator(".bi-scope-bar")).to_contain_text("All recorded dates")
        self.expect(main.locator('[name="store_id"]')).to_have_count(0)

        health = main.locator("section").filter(has=page.get_by_role("heading", name="Platform health", exact=True))
        administration = main.locator("section").filter(has=page.get_by_role("heading", name="Store administration", exact=True))
        self.expect(health).to_contain_text("Database check passed")
        self.expect(health).to_contain_text("Local SQLite")
        for label, value in (("Registered stores", len(stores)), ("Active", sum(x["active"] == 1 for x in stores)),
                             ("Inactive", sum(x["active"] == 0 for x in stores))):
            metric = administration.locator(".bi-mini-metrics").get_by_text(label, exact=True).locator("..")
            self.expect(metric.locator("strong")).to_have_text(f"{value:,}")
        store_ids = administration.locator('button[data-act^="mg-store:"]').evaluate_all(
            "(buttons) => buttons.map(button => Number(button.dataset.act.split(':')[1]))")
        self.assertEqual(len(store_ids), min(5, len(stores)))
        self.assertEqual(len(set(store_ids)), len(store_ids))
        store_by_id = {s["id"]: s for s in stores}
        for store_id in store_ids:
            self.assertIn(store_id, store_by_id)
            record = store_by_id[store_id]
            row = administration.locator("tbody tr").filter(has=page.locator(f'[data-act="mg-store:{store_id}"]'))
            self.expect(row).to_contain_text(record["name"])
            self.expect(row.get_by_text("Active" if record["active"] else "Inactive", exact=True)).to_be_visible()

        # Each displayed count must agree with the real authorized aggregate
        # response, rather than a store-specific report or fabricated zero.
        for label, value in (("Orders created", sum(x["count"] for x in report["orders"])),
                             ("Low-stock listings", report["low_stock"]),
                             ("Purchase orders", sum(x["count"] for x in report["procurement"]))):
            metric = main.locator(".bi-metric").filter(has=page.get_by_text(label, exact=True))
            self.expect(metric.locator("strong")).to_have_text(f"{value:,}")
        self.expect(main.get_by_role("button", name="View movement report", exact=True)).to_be_visible()
        self.expect(main.locator('[data-act="newpo"]')).to_have_count(0)
        self.expect(main.locator('[data-act^="order:"]')).to_have_count(0)
        for width in (1024, 768, 390):
            page.set_viewport_size({"width": width, "height": 900})
            self.expect(health).to_be_visible()
            self.expect(administration).to_be_visible()
            self.no_page_overflow(page)

        selected = store_ids[0]
        administration.locator(f'[data-act="mg-store:{selected}"]').click()
        self.ready(page, store_by_id[selected]["name"])
        self.go(page, "Overview", 390)
        administration.locator('[data-act="nav:Stores"]').click()
        self.ready(page, "Stores")
        self.go(page, "Overview", 390)
        main.get_by_role("button", name="View movement report", exact=True).click()
        self.ready(page, "Business intelligence")
        self.expect(main.locator(".bi-scope-bar")).to_contain_text("All stores (aggregate)")
        self.expect(main.locator('[data-act="bi-tab:movements"]')).to_have_attribute("aria-pressed", "true")

    def test_admin_overview_independent_source_failures_and_recovery(self):
        page = self.start_role("admin", 390)
        main = page.locator("#main")
        health = main.locator("section").filter(has=page.get_by_role("heading", name="Platform health", exact=True))
        administration = main.locator("section").filter(has=page.get_by_role("heading", name="Store administration", exact=True))
        orders = main.locator(".bi-metric").filter(has=page.get_by_text("Orders created", exact=True))
        headers = {"Authorization": "Bearer " + page.evaluate("sessionStorage.getItem('agri_token')")}
        response = page.request.get(self.url + "/api/v1/reports", headers=headers)
        self.assertEqual(response.status, 200)
        report = response.json()

        def refresh():
            main.locator('[data-act="reload"]').click()
            self.ready(page, "Platform overview")

        # Fault injections affect only the browser's test requests; the
        # disposable server and its records remain untouched.
        cases = (
            ("health", "Health check unavailable", {"status": "ok", "database": "unknown"}),
            ("admin/stores", "Store information unavailable", [{"id": 1, "active": 1}]),
            ("reports?*", "Aggregate report unavailable", {**report, "store_id": 1}),
            ("reports?*", "Aggregate report unavailable", {**report, "inventory": None}),
        )
        for endpoint, unavailable, malformed in cases:
            for status, data in ((503, {"detail": "Synthetic unavailable source"}), (200, malformed)):
                with self.subTest(endpoint=endpoint, status=status):
                    pattern = "**/api/v1/" + endpoint

                    def fail_source(route):
                        route.fulfill(status=status, json=data)

                    page.route(pattern, fail_source)
                    try:
                        refresh()
                        self.expect(main).to_contain_text(unavailable)
                        if endpoint == "health":
                            self.expect(health).not_to_contain_text("Database check passed")
                        else:
                            self.expect(health).to_contain_text("Database check passed")
                        if endpoint == "admin/stores":
                            self.expect(administration).not_to_contain_text("No registered stores")
                            self.expect(administration.locator('button[data-act^="mg-store:"]')).to_have_count(0)
                        else:
                            self.expect(administration).not_to_contain_text("Store information unavailable")
                            self.expect(administration.locator('button[data-act^="mg-store:"]').first).to_be_visible()
                        if endpoint.startswith("reports"):
                            self.expect(orders).to_have_count(0)
                        else:
                            self.expect(orders.locator("strong")).to_have_text(f'{sum(x["count"] for x in report["orders"]):,}')
                        self.no_page_overflow(page)
                    finally:
                        page.unroute(pattern, fail_source)
                    refresh()
                    self.expect(main).not_to_contain_text(unavailable)
                    self.expect(health).to_contain_text("Database check passed")
                    self.expect(orders).to_be_visible()
                    self.expect(administration.locator('button[data-act^="mg-store:"]').first).to_be_visible()

        # Only an explicitly successful, valid empty directory is a verified
        # zero; an unavailable or malformed response must not imply zero.
        pattern = "**/api/v1/admin/stores"
        def empty_stores(route):
            route.fulfill(status=200, json=[])
        page.route(pattern, empty_stores)
        try:
            refresh()
            self.expect(administration).to_contain_text("No registered stores")
            self.expect(administration).not_to_contain_text("Store information unavailable")
            self.expect(administration.locator('button[data-act^="mg-store:"]')).to_have_count(0)
            self.expect(health).to_contain_text("Database check passed")
            self.expect(orders).to_be_visible()
        finally:
            page.unroute(pattern, empty_stores)
        refresh()
        self.expect(administration).not_to_contain_text("No registered stores")

    def test_account_overview_scoped_counts_filters_permissions_and_recovery(self):
        # Read-only account fixtures in the disposable loopback SQLite database.
        # These accounts have intentionally unusable credential hashes; only the
        # seeded demo roles sign in, and no fixture account status is changed.
        prefix = f"QA-ACCOUNT-{secrets.token_hex(4)}"
        ids = {}
        with sqlite3.connect(self.fixture_db) as db:
            for label, role, store_id, active in (
                ("ActiveStaff", "staff", 1, 1),
                ("DisabledStaff", "staff", 1, 0),
                ("PeerManager", "manager", 1, 1),
                ("ForeignStaff", "staff", 2, 1),
                ("UnassignedFarmer", "farmer", None, 1),
            ):
                ids[label] = db.execute(
                    "INSERT INTO users(name,email,hash,role,store_id,active) VALUES(?,?,?,?,?,?)",
                    (f"{prefix} {label}", f"{prefix.lower()}-{label.lower()}@example.invalid",
                     "unusable-test-hash", role, store_id, active),
                ).lastrowid

        def remove_fixtures():
            with sqlite3.connect(self.fixture_db) as db:
                db.execute("DELETE FROM users WHERE name LIKE ?", (prefix + " %",))
        self.addCleanup(remove_fixtures)

        with sqlite3.connect(self.fixture_db) as db:
            db.row_factory = sqlite3.Row
            platform_rows = [dict(r) for r in db.execute(
                "SELECT id,name,email,role,store_id,active FROM users")]
        store_rows = [r for r in platform_rows if r["store_id"] == 1]

        def table(p, kind):
            return p.locator(f'[data-mg-table="{kind}"]')

        def detail_ids(p, kind):
            return set(table(p, kind).locator('[data-act^="mg-account:"]').evaluate_all(
                "(buttons) => buttons.map(b => Number(b.dataset.act.split(':')[1]))"
            ))

        def shortcut(p, name):
            return p.locator(f'#main [data-act="mg-account-filter:{name}"]')

        def verify_counts(p, rows):
            active = sum(r["active"] == 1 for r in rows)
            for label, count in (("Total accounts", len(rows)), ("Active accounts", active),
                                 ("Roles represented", len({r["role"] for r in rows})),
                                 ("Disabled accounts", len(rows) - active)):
                self.expect(p.locator(".mg-account-overview .mg-stat").filter(
                    has_text=label).locator("strong")).to_have_text(f"{count:,}")

        def verify_shortcuts(p, kind, rows):
            filters = p.locator(f'[data-mg-filter="{kind}"]')
            status = filters.locator('select[name="status"]')
            shortcut(p, "0").click()
            self.expect(status).to_have_value("0")
            self.expect(shortcut(p, "0")).to_have_attribute("aria-pressed", "true")
            self.expect(shortcut(p, "all")).to_have_attribute("aria-pressed", "false")
            self.assertEqual(detail_ids(p, kind), {r["id"] for r in rows if not r["active"]})
            status.select_option("1")
            self.expect(shortcut(p, "1")).to_have_attribute("aria-pressed", "true")
            self.expect(shortcut(p, "0")).to_have_attribute("aria-pressed", "false")
            self.assertEqual(detail_ids(p, kind), {r["id"] for r in rows if r["active"]})
            filters.get_by_role("button", name="Clear filters", exact=True).click()
            self.expect(status).to_have_value("")
            self.expect(shortcut(p, "all")).to_have_attribute("aria-pressed", "true")
            self.assertEqual(detail_ids(p, kind), {r["id"] for r in rows})
            verify_counts(p, rows)  # summary must not turn into filtered counts
            return filters

        manager = self.start_role("manager", 1024)
        requests = []
        manager.on("request", lambda request: requests.append(urlsplit(request.url).path))
        self.go(manager, "Staff", 1024)
        self.ready(manager, "Store staff")
        verify_counts(manager, store_rows)
        self.assertEqual(detail_ids(manager, "staff"), {r["id"] for r in store_rows})
        self.assertNotIn("/api/v1/admin/users", requests)
        self.assertNotIn("/api/v1/admin/stores", requests)
        self.expect(table(manager, "staff")).not_to_contain_text(prefix + " ForeignStaff")
        filters = verify_shortcuts(manager, "staff", store_rows)
        self.expect(filters.locator('select[name="store"]')).to_have_count(0)
        search = filters.get_by_role("searchbox")
        search.fill(prefix)
        self.assertEqual(detail_ids(manager, "staff"),
                         {ids["ActiveStaff"], ids["DisabledStaff"], ids["PeerManager"]})
        filters.locator('select[name="role"]').select_option("staff")
        self.assertEqual(detail_ids(manager, "staff"), {ids["ActiveStaff"], ids["DisabledStaff"]})
        shortcut(manager, "0").click()
        self.expect(search).to_have_value(prefix)
        self.assertEqual(detail_ids(manager, "staff"), {ids["DisabledStaff"]})
        filters.get_by_role("button", name="Clear filters", exact=True).click()
        search.fill(f"#{ids['PeerManager']}")
        self.assertEqual(detail_ids(manager, "staff"), {ids["PeerManager"]})
        self.expect(table(manager, "staff").locator('[data-act^="userstatus:"]')).to_have_count(0)
        manager.locator(f'#main [data-act="mg-account:{ids["PeerManager"]}"]').click()
        self.ready(manager, prefix + " PeerManager")
        self.expect(manager.locator('#main [data-act^="userstatus:"]')).to_have_count(0)
        self.go(manager, "Staff", 1024)
        self.expect(search).to_have_value(f"#{ids['PeerManager']}")
        filters.get_by_role("button", name="Clear filters", exact=True).click()
        self.expect(search).to_have_value("")
        self.expect(manager.locator(f'#main [data-act="userstatus:{ids["ActiveStaff"]}"]')).to_have_count(1)
        self.expect(manager.locator(f'#main [data-act="userstatus:{ids["DisabledStaff"]}"]')).to_have_count(1)
        summary = manager.locator(".mg-account-permissions > summary")
        self.expect(summary).to_have_text("Role permissions")
        summary.click()
        self.expect(manager.locator(".mg-account-permissions")).to_have_attribute("open", "")
        self.expect(manager.locator(".mg-account-permissions")).to_contain_text("Store staff")
        self.expect(manager.locator(".mg-account-permissions")).to_contain_text("Store manager")
        for width in (390, 768, 1024, 1440):
            manager.set_viewport_size({"width": width, "height": 900})
            self.no_page_overflow(manager)

        # The current endpoint intentionally omits store IDs for manager
        # responses. A conflicting explicit scope must never be rendered.
        pattern = "**/api/v1/staff"
        def foreign_account(route):
            rows = route.fetch().json()
            route.fulfill(json=[*rows, {"id": ids["ForeignStaff"], "name": prefix + " foreign response",
                                       "email": "foreign@example.invalid", "role": "staff",
                                       "store_id": 2, "active": 1}])
        manager.route(pattern, foreign_account)
        try:
            manager.reload()
            self.expect(manager.locator("#main .workspace-error")).to_contain_text(
                "Account records could not be verified.")
            self.expect(manager.locator(".mg-account-overview")).to_have_count(0)
            self.expect(manager.locator("#main")).not_to_contain_text(prefix + " foreign response")
            self.expect(manager.locator('#main [data-act^="userstatus:"]')).to_have_count(0)
        finally:
            manager.unroute(pattern, foreign_account)
        manager.get_by_role("button", name="Retry", exact=True).click()
        self.ready(manager, "Store staff")
        verify_counts(manager, store_rows)
        self.assertEqual(detail_ids(manager, "staff"), {r["id"] for r in store_rows})

        admin = self.start_role("admin", 390)
        self.go(admin, "Users", 390)
        self.ready(admin, "Users and roles")
        verify_counts(admin, platform_rows)
        self.assertEqual(detail_ids(admin, "users"), {r["id"] for r in platform_rows})
        filters = verify_shortcuts(admin, "users", platform_rows)
        filters.locator('select[name="store"]').select_option("2")
        self.assertEqual(detail_ids(admin, "users"), {r["id"] for r in platform_rows if r["store_id"] == 2})
        filters.locator('select[name="store"]').select_option("unassigned")
        self.assertEqual(detail_ids(admin, "users"),
                         {r["id"] for r in platform_rows if r["store_id"] is None})
        self.expect(table(admin, "users")).not_to_contain_text(prefix + " ForeignStaff")
        filters.get_by_role("button", name="Clear filters", exact=True).click()
        filters.get_by_role("searchbox").fill(
            next(r["email"] for r in platform_rows if r["id"] == ids["ForeignStaff"]))
        self.assertEqual(detail_ids(admin, "users"), {ids["ForeignStaff"]})
        self.expect(table(admin, "users").get_by_role("columnheader", name="Last login")).to_have_count(0)
        self.expect(table(admin, "users").get_by_role("columnheader", name="Modules")).to_have_count(0)
        for width in (390, 768, 1024, 1440):
            admin.set_viewport_size({"width": width, "height": 900})
            self.no_page_overflow(admin)

        staff = self.start_role("staff", 390)
        self.expect(staff.locator('[data-act="nav:Staff"]')).to_have_count(0)
        self.expect(staff.locator('[data-act="nav:Users"]')).to_have_count(0)
        denied_requests = []
        staff.on("request", lambda request: denied_requests.append(urlsplit(request.url).path))
        staff.goto(self.url + f"/#/account-detail/{ids['ActiveStaff']}")
        self.ready(staff)
        self.expect(staff.locator(".mg-account-overview")).to_have_count(0)
        self.expect(staff.locator("#main")).not_to_contain_text(prefix)
        self.assertNotIn("/api/v1/staff", denied_requests)
        self.assertNotIn("/api/v1/admin/users", denied_requests)

    def test_admin_store_directory_verified_filters_detail_and_recovery(self):
        # Seed only this disposable SQLite fixture; no production or remote
        # datastore is reachable. These test accounts cannot sign in. The
        # browser reconciles counts/membership against genuine authorized GETs.
        prefix = "QA-STORE-DIR-" + secrets.token_hex(4)
        store_ids = []
        names = [prefix + " Active", prefix + " Inactive"]
        locations = [prefix + " North", prefix + " South"]
        member_names = [prefix + " AssignedStaff", prefix + " OtherStaff"]
        with sqlite3.connect(self.fixture_db) as db:
            for index, enabled in enumerate((1, 0)):
                sid = db.execute("INSERT INTO stores(name,location,active) VALUES(?,?,?)",
                                 (names[index], locations[index], enabled)).lastrowid
                store_ids.append(sid)
                db.execute(
                    "INSERT INTO users(name,email,hash,role,store_id,active) VALUES(?,?,?,?,?,?)",
                    (member_names[index], f"{prefix.lower()}-{index}@example.invalid",
                     "unusable-test-hash", "staff", sid, 1),
                )

        def cleanup():
            with sqlite3.connect(self.fixture_db) as db:
                for sid in store_ids:
                    db.execute("DELETE FROM users WHERE store_id=?", (sid,))
                    db.execute("DELETE FROM stores WHERE id=?", (sid,))
        self.addCleanup(cleanup)

        page = self.start_role("admin", 390)
        main = page.locator("#main")
        headers = {"Authorization": "Bearer " + page.evaluate("sessionStorage.getItem('agri_token')")}

        def get(path):
            response = page.request.get(self.url + "/api/v1" + path, headers=headers)
            self.assertEqual(response.status, 200)
            return response.json()

        stores, users = get("/admin/stores"), get("/admin/users")
        self.assertTrue(set(store_ids).issubset({r["id"] for r in stores}))
        writes = []
        page.on("request", lambda request: writes.append(request.method)
                if urlsplit(request.url).path.startswith("/api/v1/admin/stores")
                and request.method != "GET" else None)

        def detail_ids():
            return set(main.locator('[data-mg-table="stores"] [data-act^="mg-store:"]').evaluate_all(
                "(buttons) => buttons.map(b => Number(b.dataset.act.split(':')[1]))"))

        def shortcut(status):
            return main.locator(f'[data-store-status="{status}"]')

        def counts(rows):
            for status in ("", "1", "0"):
                count = sum(1 for r in rows if not status or str(r["active"]) == status)
                self.expect(shortcut(status).locator("strong")).to_have_text(f"{count:,}")

        self.go(page, "Stores", 390)
        self.ready(page, "Stores")
        counts(stores)
        self.assertEqual(detail_ids(), {r["id"] for r in stores})
        filters = main.locator('[data-mg-filter="stores"]')
        status = filters.locator('select[name="status"]')
        search = filters.get_by_role("searchbox")
        shortcut("0").click()
        self.expect(status).to_have_value("0")
        self.expect(shortcut("0")).to_have_attribute("aria-pressed", "true")
        self.expect(shortcut("")).to_have_attribute("aria-pressed", "false")
        self.assertEqual(detail_ids(), {r["id"] for r in stores if r["active"] == 0})
        status.select_option("1")
        self.expect(shortcut("1")).to_have_attribute("aria-pressed", "true")
        self.expect(shortcut("0")).to_have_attribute("aria-pressed", "false")
        self.assertEqual(detail_ids(), {r["id"] for r in stores if r["active"] == 1})
        search.fill(prefix)
        self.assertEqual(detail_ids(), {store_ids[0]})
        shortcut("").click()
        self.expect(search).to_have_value(prefix)
        self.expect(status).to_have_value("")
        self.assertEqual(detail_ids(), set(store_ids))
        search.fill(locations[1])
        self.assertEqual(detail_ids(), {store_ids[1]})
        search.fill(prefix + " no match")
        self.assertEqual(detail_ids(), set())
        self.expect(main).to_contain_text("No matching stores")
        counts(stores)  # platform summary is independent of search and status.
        filters.get_by_role("button", name="Clear filters", exact=True).click()
        self.expect(search).to_have_value("")
        self.expect(shortcut("")).to_have_attribute("aria-pressed", "true")
        self.assertEqual(detail_ids(), {r["id"] for r in stores})
        search.fill(names[0])
        for width in (360, 390, 768, 1440):
            page.set_viewport_size({"width": width, "height": 900})
            self.no_page_overflow(page)
        page.set_viewport_size({"width": 390, "height": 900})

        # Assigned accounts have a separate failure boundary. A verified
        # store profile remains usable, including its authorized status
        # action, even if the account source is unavailable or malformed.
        user_pattern = "**/api/v1/admin/users"
        for code, response in ((503, {"detail": "Synthetic unavailable accounts"}),
                               (200, [*users, users[0]])):
            with self.subTest(assigned_accounts_status=code):
                def fail_accounts(route):
                    route.fulfill(status=code, json=response)

                page.route(user_pattern, fail_accounts)
                try:
                    page.get_by_role("button", name="Details for " + names[0], exact=True).click()
                    self.ready(page, names[0])
                    self.expect(main).to_contain_text("Assigned accounts unavailable")
                    self.expect(main.locator(".mg-details")).to_contain_text(locations[0])
                    self.expect(page.get_by_role("button", name="Deactivate " + names[0], exact=True)).to_be_visible()
                    self.expect(page.get_by_role("button", name="Retry assigned accounts", exact=True)).to_be_visible()
                    self.expect(main).not_to_contain_text(member_names[0])
                    self.expect(main).not_to_contain_text(member_names[1])
                    self.no_page_overflow(page)
                finally:
                    page.unroute(user_pattern, fail_accounts)
                page.get_by_role("button", name="Retry assigned accounts", exact=True).click()
                self.ready(page, names[0])
                self.expect(main).not_to_contain_text("Assigned accounts unavailable")
                self.expect(main).to_contain_text(member_names[0])
                self.expect(main).not_to_contain_text(member_names[1])
                self.go(page, "Stores", 390)
                self.expect(search).to_have_value(names[0])
                self.assertEqual(detail_ids(), {store_ids[0]})

        # Unverifiable snapshots are not empty store directories: no stale
        # count, activation, onboarding or details are available before Retry.
        store_pattern = "**/api/v1/admin/stores"
        for code, response in ((503, {"detail": "Synthetic unavailable stores"}),
                               (200, [*stores, stores[0]]),
                               (200, [{**stores[0], "active": "0"}, *stores[1:]]),
                               (200, [{**stores[0], "location": None}, *stores[1:]])):
            with self.subTest(store_status=code, response=response):
                def fail_stores(route):
                    route.fulfill(status=code, json=response)

                page.route(store_pattern, fail_stores)
                try:
                    # Click the existing navigation link rather than reloading,
                    # so retained in-session filters remain testable.
                    page.get_by_role("button", name="Open navigation", exact=True).click()
                    page.locator('#sidebar [data-act="nav:Stores"]').click()
                    self.expect(main.locator(".workspace-error")).to_be_visible()
                    self.expect(main.locator("[data-store-status]")).to_have_count(0)
                    self.expect(main.locator('[data-act^="storestatus:"]')).to_have_count(0)
                    self.expect(main.locator('[data-act^="mg-store:"]')).to_have_count(0)
                    self.expect(page.get_by_role("button", name="Add store", exact=True)).to_have_count(0)
                    self.expect(main).not_to_contain_text("No stores found")
                    self.no_page_overflow(page)
                finally:
                    page.unroute(store_pattern, fail_stores)
                page.get_by_role("button", name="Retry", exact=True).click()
                self.ready(page, "Stores")
                self.expect(search).to_have_value(names[0])
                counts(stores)
                self.assertEqual(detail_ids(), {store_ids[0]})

        # A valid empty response is explicitly distinct from both a filter
        # miss and a failed source. No mutation issued in this test.
        def empty_stores(route):
            route.fulfill(status=200, json=[])
        page.route(store_pattern, empty_stores)
        try:
            self.go(page, "Stores", 390)
            counts([])
            self.expect(main).to_contain_text("No stores found")
            self.expect(main).not_to_contain_text("No matching stores")
            self.expect(main.locator('[data-act^="storestatus:"]')).to_have_count(0)
        finally:
            page.unroute(store_pattern, empty_stores)
        self.go(page, "Stores", 390)
        counts(stores)

        # A status confirmation cannot rely on the earlier good detail
        # snapshot: it must refetch, reject invalid state and recover safely.
        page.get_by_role("button", name="Details for " + names[0], exact=True).click()
        self.ready(page, names[0])
        def bad_confirmation(route):
            route.fulfill(status=200, json=[*stores, stores[0]])
        page.route(store_pattern, bad_confirmation)
        try:
            page.get_by_role("button", name="Deactivate " + names[0], exact=True).click()
            self.expect(main.locator(".workspace-error")).to_be_visible()
            self.expect(main.locator("#mg-admin-form")).to_have_count(0)
            self.expect(page.get_by_role("button", name="Deactivate", exact=True)).to_have_count(0)
        finally:
            page.unroute(store_pattern, bad_confirmation)
        page.get_by_role("button", name="Retry", exact=True).click()
        self.ready(page, "Deactivate " + names[0])
        self.expect(page.get_by_role("button", name="Deactivate", exact=True)).to_be_visible()
        self.expect(main.locator(".mg-details")).to_contain_text("Active")
        self.expect(main.locator(".mg-details")).to_contain_text("Inactive")
        page.get_by_role("button", name=re.compile("Cancel")).click()
        self.ready(page, "Stores")
        self.assertEqual(writes, [])
        self.assertEqual(get("/admin/stores"), stores)

    def test_account_mutations_require_verified_scoped_acknowledgement(self):
        """Only a matching receipt plus a fresh scoped read can confirm a write."""
        prefix = "QA-S10-A03-" + secrets.token_hex(5)
        manager = self.start_role("manager", 1024)
        headers = {"Authorization": "Bearer " + manager.evaluate("sessionStorage.getItem('agri_token')")}
        response = manager.request.get(self.url + "/api/v1/me", headers=headers)
        self.assertEqual(response.status, 200)
        store_id = response.json()["store_id"]

        def clean():
            # None of these disposable test accounts signs in. Remove only
            # the synthetic accounts and their own audit records.
            with sqlite3.connect(self.fixture_db) as db:
                for (uid,) in db.execute("SELECT id FROM users WHERE name LIKE ?", (prefix + "%",)).fetchall():
                    db.execute("DELETE FROM audit WHERE entity='User' AND ref=?", (uid,))
                    db.execute("DELETE FROM users WHERE id=?", (uid,))
        self.addCleanup(clean)

        def open_create(p, navigation, width, name, email, credential, role=None):
            self.go(p, navigation, width)
            p.get_by_role("button", name="Add staff" if navigation == "Staff" else "Add user",
                          exact=True).click()
            self.ready(p, "Create staff account" if navigation == "Staff" else "Create user account")
            form = p.locator("#mg-admin-form")
            form.get_by_label("Full name").fill(name)
            form.get_by_label("Email address").fill(email)
            form.get_by_label("Temporary password").fill(credential)
            if role is not None:
                form.get_by_label("Account role").select_option(value=role)
                if role in ("manager", "staff"):
                    form.get_by_label("Store assignment").select_option(value=str(store_id))
            else:
                self.expect(form.locator('select[name="role"], select[name="store_id"]')).to_have_count(0)
            return form

        def unseen_credential(p, credential):
            # The password is only for the write. It must not enter recovery
            # state, either storage, or the rendered notice.
            self.assertFalse(p.evaluate("""(secret) => [
                JSON.stringify(managementState().adminWrites || {}),
                JSON.stringify(sessionStorage), JSON.stringify(localStorage),
                document.querySelector('#main').innerText,
                ...[...document.querySelectorAll('input[type=password]')].map(el => el.value)
            ].some(value => value.includes(secret))""", credential))

        def review(p, heading, name, label, add_button, credential=None):
            self.ready(p, heading)
            warning = p.locator("#main .mg-write-warning")
            self.expect(warning).to_contain_text("Administration change not confirmed")
            self.expect(warning).to_contain_text(label)
            self.expect(p.locator("#toast")).not_to_have_text("Administration change saved")
            self.expect(p.get_by_role("button", name=add_button, exact=True)).to_have_count(0)
            self.expect(p.locator('#main [data-act^="userstatus:"]')).to_have_count(0)
            if credential:
                unseen_credential(p, credential)
            p.get_by_role("button", name="View matching record", exact=True).click()
            self.ready(p, name)
            self.expect(warning).to_be_visible()
            self.expect(p.locator('#main [data-act^="userstatus:"]')).to_have_count(0)
            p.get_by_role("button", name="I reviewed the records", exact=True).click()
            self.ready(p, name)
            self.expect(warning).to_have_count(0)

        first_name, second_name = prefix + " first staff", prefix + " second staff"
        first_email, second_email = prefix.lower() + "-first@example.invalid", prefix.lower() + "-second@example.invalid"
        first_password, second_password = secrets.token_urlsafe(24), secrets.token_urlsafe(24)
        staff_pattern = "**/api/v1/staff"
        writes, receipts, reads = [], [], []
        patch_receipts, patches, corrupt_reads = [], [], []
        corrupt_create, corrupt_next_read = [False], [False]
        requests = []
        manager.on("request", lambda request: requests.append(urlsplit(request.url).path))

        def staff(route):
            request = route.request
            if request.method == "POST":
                payload = request.post_data_json
                # Keep only non-credential request metadata for assertions.
                writes.append({k: v for k, v in payload.items() if k != "password"})
                response = route.fetch()
                self.assertEqual(response.status, 200)
                receipt = response.json()
                receipts.append(receipt)
                if corrupt_create[0]:
                    # The real write committed once, but the receipt points
                    # at an account that already existed before submission.
                    route.fulfill(response=response, json={**receipt, "id": receipts[0]["id"]})
                else:
                    route.fulfill(response=response)
                return
            self.assertEqual(request.method, "GET")
            response = route.fetch()
            self.assertEqual(response.status, 200)
            rows = response.json()
            reads.append((len(receipts), len(patch_receipts), rows))
            if corrupt_next_read[0]:
                corrupt_next_read[0] = False
                corrupt_reads.append(True)
                # A valid scoped list disagrees with the acknowledged status
                # transition. A subsequent read shows the actual committed row.
                rows = [{**r, "active": 1} if r["id"] == receipts[0]["id"] else r for r in rows]
                route.fulfill(response=response, json=rows)
            else:
                route.fulfill(response=response)

        manager.route(staff_pattern, staff)
        try:
            form = open_create(manager, "Staff", 1024, first_name, first_email, first_password)
            form.get_by_role("button", name="Create account", exact=True).click()
            self.ready(manager, first_name)
            self.expect(manager.locator("#main .mg-write-warning")).to_have_count(0)
            self.expect(manager.locator(".mg-details")).to_contain_text(first_email)
            unseen_credential(manager, first_password)
            first_id = receipts[0]["id"]
            self.assertEqual(receipts[0], {"id": first_id, "name": first_name, "email": first_email,
                                           "role": "staff", "store_id": store_id, "active": 1})
            self.assertTrue(any(n == 1 and any(r["id"] == first_id and r["email"] == first_email
                                               and r["role"] == "staff" for r in rows)
                                for n, _, rows in reads))

            corrupt_create[0] = True
            form = open_create(manager, "Staff", 1024, second_name, second_email, second_password)
            form.get_by_role("button", name="Create account", exact=True).click()
            review(manager, "Store staff", second_name, second_email, "Add staff", second_password)
            self.assertEqual(writes, [{"name": first_name, "email": first_email},
                                      {"name": second_name, "email": second_email}])
            self.assertNotEqual(receipts[0]["id"], receipts[1]["id"])

            patch_pattern = f"**/api/v1/staff/{first_id}"
            def status(route):
                self.assertEqual(route.request.method, "PATCH")
                patches.append(route.request.post_data_json)
                response = route.fetch()
                self.assertEqual(response.status, 200)
                patch_receipts.append(response.json())
                corrupt_next_read[0] = len(patches) == 1
                route.fulfill(response=response)

            manager.route(patch_pattern, status)
            try:
                self.go(manager, "Staff", 1024)
                manager.get_by_role("button", name="Deactivate " + first_name, exact=True).click()
                self.ready(manager, "Deactivate " + first_name)
                manager.get_by_role("button", name="Deactivate", exact=True).click()
                review(manager, "Store staff", first_name, "Inactive", "Add staff")
                self.assertEqual(corrupt_reads, [True])
                self.assertEqual(patches, [{"active": 0}])
                self.expect(manager.locator(".mg-details")).to_contain_text("Inactive")

                manager.get_by_role("button", name="Activate " + first_name, exact=True).click()
                self.ready(manager, "Activate " + first_name)
                manager.get_by_role("button", name="Activate", exact=True).click()
                self.ready(manager, first_name)
                self.expect(manager.locator("#main .mg-write-warning")).to_have_count(0)
                self.expect(manager.locator(".mg-details")).to_contain_text("Active")
                self.assertEqual(patches, [{"active": 0}, {"active": 1}])
                self.assertTrue(any(n == 2 and any(r["id"] == first_id and r["active"] == 1
                                                   for r in rows) for _, n, rows in reads))
            finally:
                manager.unroute(patch_pattern, status)
        finally:
            manager.unroute(staff_pattern, staff)
        self.assertNotIn("/api/v1/admin/users", requests)
        self.assertNotIn("/api/v1/admin/stores", requests)

        # The platform admin must also refresh the account's store assignment.
        # A 4xx on the follow-up store read is not a definitive POST rejection.
        admin = self.start_role("admin", 390)
        admin_pattern, stores_pattern = "**/api/v1/admin/users", "**/api/v1/admin/stores"
        admin_writes, admin_receipts, failed_store_reads, admin_reads = [], [], [], []
        fail_store_read = [False]
        admin_name, farmer_name = prefix + " assigned manager", prefix + " unassigned farmer"
        admin_email, farmer_email = prefix.lower() + "-manager@example.invalid", prefix.lower() + "-farmer@example.invalid"
        admin_password, farmer_password = secrets.token_urlsafe(24), secrets.token_urlsafe(24)

        def admin_users(route):
            if route.request.method == "POST":
                payload = route.request.post_data_json
                admin_writes.append({k: v for k, v in payload.items() if k != "password"})
                response = route.fetch()
                self.assertEqual(response.status, 200)
                admin_receipts.append(response.json())
                fail_store_read[0] = len(admin_receipts) == 1
                route.fulfill(response=response)
                return
            self.assertEqual(route.request.method, "GET")
            response = route.fetch()
            self.assertEqual(response.status, 200)
            admin_reads.append((len(admin_receipts), response.json()))
            route.fulfill(response=response)

        def admin_stores(route):
            self.assertEqual(route.request.method, "GET")
            if fail_store_read[0]:
                fail_store_read[0] = False
                failed_store_reads.append(True)
                route.fulfill(status=404, content_type="application/json",
                              body='{"detail":"Synthetic follow-up read failure"}')
                return
            route.continue_()

        admin.route(admin_pattern, admin_users)
        admin.route(stores_pattern, admin_stores)
        try:
            form = open_create(admin, "Users", 390, admin_name, admin_email, admin_password, "manager")
            form.get_by_role("button", name="Create account", exact=True).click()
            review(admin, "Users and roles", admin_name, admin_email, "Add user", admin_password)
            self.assertEqual(failed_store_reads, [True])
            self.assertEqual(len(admin_writes), 1)

            form = open_create(admin, "Users", 390, farmer_name, farmer_email, farmer_password, "farmer")
            form.get_by_role("button", name="Create account", exact=True).click()
            self.ready(admin, farmer_name)
            self.expect(admin.locator("#main .mg-write-warning")).to_have_count(0)
            self.expect(admin.locator(".mg-details")).to_contain_text("Not assigned")
            unseen_credential(admin, farmer_password)
            farmer_id = admin_receipts[1]["id"]
            self.assertEqual(admin_writes, [
                {"name": admin_name, "email": admin_email, "role": "manager", "store_id": store_id},
                {"name": farmer_name, "email": farmer_email, "role": "farmer", "store_id": None},
            ])
            self.assertTrue(any(n == 2 and any(r["id"] == farmer_id and r["store_id"] is None
                                               and r["role"] == "farmer" for r in rows)
                                for n, rows in admin_reads))
        finally:
            admin.unroute(stores_pattern, admin_stores)
            admin.unroute(admin_pattern, admin_users)

        # Observe actual local data and audit rows, not intercepted HTTP replies.
        with sqlite3.connect(self.fixture_db) as db:
            actual = db.execute("SELECT name,email,role,store_id,active FROM users WHERE name LIKE ?",
                                (prefix + "%",)).fetchall()
            self.assertCountEqual(actual, [
                (first_name, first_email, "staff", store_id, 1),
                (second_name, second_email, "staff", store_id, 1),
                (admin_name, admin_email, "manager", store_id, 1),
                (farmer_name, farmer_email, "farmer", None, 1),
            ])
            for receipt in [*receipts, *admin_receipts]:
                actions = [r[0] for r in db.execute(
                    "SELECT action FROM audit WHERE entity='User' AND ref=?", (receipt["id"],))]
                self.assertCountEqual(actions, ["Provisioned", "Disabled", "Enabled"]
                                      if receipt["id"] == first_id else ["Provisioned"])

    def test_store_mutations_require_verified_scoped_acknowledgement(self):
        """Store success requires both an exact receipt and an independent read."""
        prefix = "QA-A02-" + secrets.token_hex(5)
        first_name, second_name = prefix + " North", prefix + " South"
        first_location, second_location = "Synthetic QA north", "Synthetic QA south"
        admin = self.start_role("admin", 390)
        main = admin.locator("#main")
        warning = main.locator(".mg-write-warning")
        pattern = "**/api/v1/admin/stores"
        writes, receipts, reads, patches, patch_receipts = [], [], [], [], []
        failed_reads, missing_reads = [], []
        # After the first PATCH, lose the independent read and omit the
        # target once during review. This must not permit clearing recovery.
        miss_after_commit = [0]

        def cleanup():
            # Only this suite's disposable SQLite server, synthetic rows
            # (no assigned accounts), and their audit events are touched.
            with sqlite3.connect(self.fixture_db) as db:
                for (sid,) in db.execute(
                    "SELECT id FROM stores WHERE name LIKE ?", (prefix + "%",)
                ).fetchall():
                    db.execute("DELETE FROM audit WHERE entity='Store' AND ref=?", (sid,))
                    db.execute("DELETE FROM stores WHERE id=?", (sid,))
        self.addCleanup(cleanup)

        def open_create(name, location):
            self.go(admin, "Stores", 390)
            admin.get_by_role("button", name="Add store", exact=True).click()
            self.ready(admin, "Onboard store")
            form = main.locator("#mg-admin-form")
            form.get_by_label("Store name").fill("  " + name + " ")
            form.get_by_label("Location", exact=True).fill(" " + location + "  ")
            return form

        def uncertain(label):
            self.ready(admin, "Stores")
            self.expect(warning).to_contain_text("Administration change not confirmed")
            self.expect(warning).to_contain_text(label)
            self.expect(admin.locator("#toast")).not_to_have_text("Administration change saved")
            self.expect(admin.get_by_role("button", name="Add store", exact=True)).to_have_count(0)
            self.expect(main.locator('[data-act^="storestatus:"]')).to_have_count(0)

        def review(name, location):
            admin.get_by_role("button", name="View matching record", exact=True).click()
            self.ready(admin, name)
            self.expect(warning).to_be_visible()
            self.expect(main.locator('[data-act^="storestatus:"]')).to_have_count(0)
            admin.get_by_role("button", name="I reviewed the records", exact=True).click()
            self.ready(admin, name)
            self.expect(warning).to_have_count(0)
            self.expect(main.locator(".mg-details")).to_contain_text(location)

        def stores(route):
            request = route.request
            if request.method == "POST":
                writes.append(request.post_data_json)
                response = route.fetch()
                self.assertEqual(response.status, 200)
                receipt = response.json()
                receipts.append(receipt)
                if len(receipts) == 2:
                    # The actual store was inserted, but POST's contract is
                    # ID-only. Extra status is not an authoritative receipt.
                    route.fulfill(response=response, json={**receipt, "active": 1})
                else:
                    route.fulfill(response=response)
                return
            self.assertEqual(request.method, "GET")
            if miss_after_commit[0] == 1:
                fail = route.fetch()
                self.assertEqual(fail.status, 200)
                miss_after_commit[0] = 2
                failed_reads.append(True)
                route.fulfill(status=404, content_type="application/json",
                              body='{"detail":"Synthetic follow-up read failure"}')
                return
            response = route.fetch()
            self.assertEqual(response.status, 200)
            rows = response.json()
            if miss_after_commit[0] == 2:
                miss_after_commit[0] = 0
                missing_reads.append(True)
                rows = [r for r in rows if r["id"] != receipts[0]["id"]]
                route.fulfill(response=response, json=rows)
                return
            reads.append((len(receipts), len(patch_receipts), rows))
            route.fulfill(response=response)

        admin.route(pattern, stores)
        try:
            form = open_create(first_name, first_location)
            form.get_by_role("button", name="Create store", exact=True).click()
            self.ready(admin, first_name)
            first_id = receipts[0]["id"]
            self.assertEqual(receipts[0], {"id": first_id})
            first = {"id": first_id, "name": first_name, "location": first_location, "active": 1}
            self.expect(warning).to_have_count(0)
            self.expect(main.locator(".mg-details")).to_contain_text(first_location)
            # One independent verification GET and one detail-screen GET,
            # both after the successful write, not merely a form snapshot.
            self.assertGreaterEqual(sum(n == 1 and first in rows for n, _, rows in reads), 2)

            form = open_create(second_name, second_location)
            form.get_by_role("button", name="Create store", exact=True).click()
            uncertain(second_name)
            review(second_name, second_location)
            self.assertEqual(writes, [
                {"name": first_name, "location": first_location},
                {"name": second_name, "location": second_location},
            ])
            self.assertNotEqual(receipts[1]["id"], first_id)

            patch_pattern = f"**/api/v1/admin/stores/{first_id}"

            def status(route):
                self.assertEqual(route.request.method, "PATCH")
                patches.append(route.request.post_data_json)
                response = route.fetch()
                self.assertEqual(response.status, 200)
                patch_receipts.append(response.json())
                if len(patches) == 1:
                    miss_after_commit[0] = 1
                route.fulfill(response=response)

            admin.route(patch_pattern, status)
            try:
                self.go(admin, "Stores", 390)
                admin.get_by_role("button", name="Deactivate " + first_name, exact=True).click()
                self.ready(admin, "Deactivate " + first_name)
                admin.get_by_role("button", name="Deactivate", exact=True).click()
                uncertain(first_name)
                self.assertEqual(failed_reads, [True])
                self.assertEqual(missing_reads, [True])
                self.expect(admin.get_by_role("button", name="I reviewed the records", exact=True)).to_have_count(0)
                self.expect(admin.get_by_role("button", name="View matching record", exact=True)).to_have_count(0)
                self.assertEqual(patches, [{"active": 0}])
                self.assertEqual(patch_receipts, [{"id": first_id, "active": 0}])

                # A new verified scope includes the real unchanged target
                # identity and inactive status. Review never replays PATCH.
                self.go(admin, "Stores", 390)
                uncertain(first_name)
                review(first_name, first_location)
                self.expect(main.locator(".mg-details")).to_contain_text("Inactive")
                self.assertEqual(patches, [{"active": 0}])
                admin.get_by_role("button", name="Activate " + first_name, exact=True).click()
                self.ready(admin, "Activate " + first_name)
                admin.get_by_role("button", name="Activate", exact=True).click()
                self.ready(admin, first_name)
                self.expect(warning).to_have_count(0)
                self.expect(main.locator(".mg-details")).to_contain_text("Active")
                self.assertEqual(patches, [{"active": 0}, {"active": 1}])
                self.assertEqual(patch_receipts[-1], {"id": first_id, "active": 1})
                self.assertGreaterEqual(sum(n == 2 and first in rows for _, n, rows in reads), 2)
            finally:
                admin.unroute(patch_pattern, status)
        finally:
            admin.unroute(pattern, stores)

        # Observe actual committed rows and audit history, not intercepted
        # responses. Both creations and both transitions executed once.
        with sqlite3.connect(self.fixture_db) as db:
            self.assertCountEqual(db.execute(
                "SELECT name,location,active FROM stores WHERE name LIKE ?", (prefix + "%",)
            ).fetchall(), [
                (first_name, first_location, 1), (second_name, second_location, 1)
            ])
            for receipt in receipts:
                actions = db.execute(
                    "SELECT action FROM audit WHERE entity='Store' AND ref=?", (receipt["id"],)
                ).fetchall()
                self.assertCountEqual(actions, [("Created",), ("Disabled",), ("Enabled",)]
                                      if receipt["id"] == first_id else [("Created",)])

    def test_admin_store_staff_and_audit_workflow(self):
        admin = self.start_role("admin", 390)
        self.go(admin, "Stores", 390)
        admin.get_by_role("button", name="Add store", exact=True).click()
        self.ready(admin, "Onboard store")
        store_name = "QA synthetic administration store"
        admin.get_by_label("Store name").fill(store_name)
        admin.get_by_label("Location", exact=True).fill("Synthetic QA location")
        created = []
        store_pattern = "**/api/v1/admin/stores"
        def lost_store(route):
            if route.request.method != "POST":
                route.continue_()
                return
            response = route.fetch()
            created.append((response.status, response.json()))
            route.abort()
        admin.route(store_pattern, lost_store)
        admin.get_by_role("button", name="Create store", exact=True).click()
        self.ready(admin, "Stores")
        self.assertEqual(len(created), 1)
        self.assertEqual(created[0][0], 200)
        store_id = created[0][1]["id"]
        self.expect(admin.locator(".mg-write-warning")).to_contain_text("Administration change not confirmed")
        self.expect(admin.locator(".mg-write-warning")).to_contain_text(store_name)
        self.expect(admin.get_by_role("button", name="Add store", exact=True)).to_have_count(0)
        self.expect(admin.locator('[data-mg-table="stores"] tbody tr').filter(has_text=store_name)).to_have_count(1)
        admin.get_by_role("button", name="View matching record", exact=True).click()
        self.ready(admin, store_name)
        admin.get_by_role("button", name="I reviewed the records", exact=True).click()
        self.expect(admin.locator(".mg-write-warning")).to_have_count(0)
        admin.unroute(store_pattern, lost_store)

        # The administrator provisions a manager only into the selected test store.
        self.go(admin, "Users", 390)
        admin.get_by_role("button", name="Add user", exact=True).click()
        self.ready(admin, "Create user account")
        manager_name = "QA administration manager"
        manager_email = "qa-admin-manager@example.invalid"
        manager_password = secrets.token_urlsafe(24)
        admin.get_by_label("Full name").fill(manager_name)
        admin.get_by_label("Email address").fill(manager_email)
        admin.get_by_label("Temporary password").fill(manager_password)
        assignment = admin.locator('#mg-admin-form select[name="store_id"]')
        self.expect(assignment).to_be_hidden()
        admin.locator('#mg-admin-form select[name="role"]').select_option(value="manager")
        self.expect(assignment).to_be_visible()
        self.expect(assignment).to_have_attribute("required", "")
        assignment.select_option(value=str(store_id))
        admin.get_by_role("button", name="Create account", exact=True).click()
        self.ready(admin, manager_name)
        self.expect(admin.locator(".mg-details")).to_contain_text(store_name)

        def sign_in(name, email, credential, width):
            p = self.browser.new_page(viewport={"width": width, "height": 900})
            self.addCleanup(p.close)
            errors = []
            p.on("pageerror", lambda error: errors.append(str(error)))
            self.addCleanup(lambda: self.assertEqual(errors, [], "Uncaught browser errors"))
            p.goto(self.url + "/#/sign-in")
            self.expect(p.get_by_role("heading", name="Sign in", exact=True)).to_be_visible()
            p.get_by_label("Email address").fill(email)
            p.locator('#loginform input[name="password"]').fill(credential)
            p.get_by_role("button", name="Sign in", exact=True).click()
            self.ready(p)
            if width > 850:
                self.expect(p.locator(".topbar .usertext strong")).to_have_text(name)
            return p

        manager = sign_in(manager_name, manager_email, manager_password, 1024)
        self.go(manager, "Store settings", 1024)
        self.expect(manager.locator(".mg-details")).to_contain_text(store_name)
        self.go(manager, "Staff", 1024)
        manager.get_by_role("button", name="Add staff", exact=True).click()
        self.ready(manager, "Create staff account")
        staff_name = "QA administration staff"
        staff_email = "qa-admin-staff@example.invalid"
        staff_password = secrets.token_urlsafe(24)
        manager.get_by_label("Full name").fill(staff_name)
        manager.get_by_label("Email address").fill(staff_email)
        manager.get_by_label("Temporary password").fill(staff_password)
        self.expect(manager.locator('#mg-admin-form select[name="role"]')).to_have_count(0)
        accepted = []
        staff_pattern = "**/api/v1/staff"
        def lost_account(route):
            if route.request.method != "POST":
                route.continue_()
                return
            response = route.fetch()
            accepted.append((response.status, response.json()))
            route.fulfill(status=503, content_type="application/json", body='{"detail":"Synthetic gateway failure"}')
        manager.route(staff_pattern, lost_account)
        manager.get_by_role("button", name="Create account", exact=True).click()
        self.ready(manager, "Store staff")
        self.assertEqual(len(accepted), 1)
        self.assertEqual(accepted[0][0], 200)
        staff_id = accepted[0][1]["id"]
        self.expect(manager.locator(".mg-write-warning")).to_contain_text(staff_email)
        self.expect(manager.locator(".mg-write-warning")).not_to_contain_text(staff_password)
        self.assertFalse(manager.evaluate("(secret) => Object.values(sessionStorage).some(v => v.includes(secret))", staff_password))
        self.expect(manager.get_by_role("button", name="Add staff", exact=True)).to_have_count(0)
        self.expect(manager.locator('[data-mg-table="staff"] tbody tr').filter(has_text=staff_email)).to_have_count(1)
        manager.get_by_role("button", name="View matching record", exact=True).click()
        self.ready(manager, staff_name)
        manager.get_by_role("button", name="I reviewed the records", exact=True).click()
        self.expect(manager.locator(".mg-write-warning")).to_have_count(0)
        manager.unroute(staff_pattern, lost_account)

        staff = sign_in(staff_name, staff_email, staff_password, 768)
        self.expect(staff.locator('[data-act="nav:Staff"]')).to_have_count(0)
        self.expect(staff.locator('[data-act="nav:Audit"]')).to_have_count(0)
        other_manager = self.start_role("manager", 1024)
        self.go(other_manager, "Staff", 1024)
        self.expect(other_manager.locator("#main")).not_to_contain_text(staff_email)

        # A committed deactivation whose response is lost is reviewed from
        # the real list; it revokes the staffed account's previous session.
        status_pattern = f"**/api/v1/staff/{staff_id}"
        statuses = []
        def lost_status(route):
            if route.request.method != "PATCH":
                route.continue_()
                return
            response = route.fetch()
            statuses.append(response.status)
            route.abort()
        manager.route(status_pattern, lost_status)
        manager.get_by_role("button", name="Deactivate "+staff_name, exact=True).click()
        self.ready(manager, "Deactivate "+staff_name)
        manager.get_by_role("button", name="Deactivate", exact=True).click()
        self.ready(manager, "Store staff")
        self.assertEqual(statuses, [200])
        self.expect(manager.locator(".mg-write-warning")).to_contain_text("Inactive")
        self.expect(manager.get_by_role("button", name="Activate "+staff_name, exact=True)).to_have_count(0)
        staff.reload()
        self.expect(staff.get_by_role("heading", name="Sign in", exact=True)).to_be_visible()
        manager.get_by_role("button", name="View matching record", exact=True).click()
        self.ready(manager, staff_name)
        manager.get_by_role("button", name="I reviewed the records", exact=True).click()
        self.expect(manager.locator(".mg-write-warning")).to_have_count(0)
        manager.unroute(status_pattern, lost_status)
        manager.get_by_role("button", name="Activate "+staff_name, exact=True).click()
        self.ready(manager, "Activate "+staff_name)
        manager.reload()
        self.ready(manager, staff_name)  # reload never changes status
        self.expect(manager.locator(".mg-details")).to_contain_text("Inactive")
        manager.get_by_role("button", name="Activate "+staff_name, exact=True).click()
        self.ready(manager, "Activate "+staff_name)
        manager.get_by_role("button", name="Activate", exact=True).click()
        self.ready(manager, staff_name)
        self.expect(manager.locator(".mg-details")).to_contain_text("Active")

        # Seed only this disposable SQLite fixture, not a live database. The
        # already committed staff events are now older than the legacy 300-row
        # boundary. The browser must query the full read-only history, not
        # merely filter a locally cached latest page.
        with sqlite3.connect(self.fixture_db) as db:
            db.executemany(
                "INSERT INTO audit(store_id,actor,entity,ref,action,reason,created) VALUES(?,?,?,?,?,?,?)",
                [(store_id, manager_name, "Inventory", 100000+i, "Adjusted",
                  f"QA paging fixture {i}", "2026-06-19T12:00:00Z") for i in range(305)],
            )

        def event_ids(p):
            return p.locator('[data-mg-table="audit"] [data-act^="mg-audit:"]').evaluate_all(
                "(buttons) => buttons.map(b => Number(b.dataset.act.split(':')[1]))"
            )

        def is_history(response):
            return urlsplit(response.url).path == "/api/v1/audit/history" and response.status == 200

        self.go(manager, "Audit", 1024)
        rows = manager.locator('[data-mg-table="audit"] tbody tr')
        self.expect(rows).to_have_count(50)
        first = event_ids(manager)
        self.assertEqual(first, sorted(first, reverse=True))
        self.assertEqual(len(set(first)), 50)
        self.expect(rows.filter(has_text=f"User #{staff_id}")).to_have_count(0)
        self.expect(manager.locator('[data-mg-filter="audit"] select[name="store_id"]')).to_have_count(0)

        with manager.expect_response(is_history) as older:
            manager.get_by_role("button", name="Older events", exact=True).click()
        self.assertEqual(parse_qs(urlsplit(older.value.url).query).get("before_id"), [str(first[-1])])
        self.ready(manager, "Audit trail")
        self.expect(rows).to_have_count(50)
        second = event_ids(manager)
        self.assertEqual(second, sorted(second, reverse=True))
        self.assertLess(second[0], first[-1])
        self.assertFalse(set(first)&set(second))
        with manager.expect_response(is_history) as newer:
            manager.get_by_role("button", name="Newer events", exact=True).click()
        self.assertNotIn("before_id", parse_qs(urlsplit(newer.value.url).query))
        self.ready(manager, "Audit trail")
        self.assertEqual(event_ids(manager), first)

        # Editing the form does not silently change applied results.
        form = manager.locator('[data-mg-filter="audit"]')
        form.locator('select[name="entity"]').select_option(value="User")
        self.assertEqual(event_ids(manager), first)
        with manager.expect_response(is_history) as filtered:
            form.get_by_role("button", name="Apply filters", exact=True).click()
        query = parse_qs(urlsplit(filtered.value.url).query)
        self.assertEqual(query.get("entity"), ["User"])
        self.assertNotIn("before_id", query)
        self.assertNotIn("store_id", query)
        self.ready(manager, "Audit trail")
        audit_rows = rows.filter(has_text=f"User #{staff_id}")
        self.expect(audit_rows).to_have_count(3)
        self.expect(audit_rows.filter(has_text="Provisioned")).to_have_count(1)
        self.expect(audit_rows.filter(has_text="Disabled")).to_have_count(1)
        self.expect(audit_rows.filter(has_text="Enabled")).to_have_count(1)
        detail_button = audit_rows.filter(has_text="Disabled").get_by_role("button", name=re.compile("Audit event"))
        detail_id = int(detail_button.get_attribute("data-act").split(":")[1])
        with manager.expect_response(lambda r: urlsplit(r.url).path == f"/api/v1/audit/history/{detail_id}" and r.status == 200):
            detail_button.click()
        self.ready(manager, f"Audit event #{detail_id}")
        self.expect(manager.locator(".mg-details")).to_contain_text("Disabled")
        self.expect(manager.locator(".mg-details")).to_contain_text(manager_name)
        manager.reload()
        self.ready(manager, f"Audit event #{detail_id}")
        self.expect(manager.locator(".mg-details")).to_contain_text("Disabled")

        self.go(other_manager, "Audit", 1024)
        self.expect(other_manager.locator("#main")).not_to_contain_text(f"User #{staff_id}")
        other_token = other_manager.evaluate("sessionStorage.getItem('agri_token')")
        denied = other_manager.request.get(self.url + f"/api/v1/audit/history/{detail_id}",
                                           headers={"Authorization": "Bearer " + other_token})
        self.assertEqual(denied.status, 404)
        other_manager.goto(self.url + f"/#/audit-detail/{detail_id}")
        self.expect(other_manager.locator("#main .workspace-error")).to_be_visible()
        self.expect(other_manager.locator(".mg-details")).to_have_count(0)

        # Store closure invalidates both store membership sessions, never
        # deleting the records; platform audit retains the authorized event.
        staff = sign_in(staff_name, staff_email, staff_password, 768)
        self.go(admin, "Stores", 390)
        admin.get_by_role("button", name="Details for "+store_name, exact=True).click()
        self.ready(admin, store_name)
        admin.get_by_role("button", name="Deactivate "+store_name, exact=True).click()
        self.ready(admin, "Deactivate "+store_name)
        admin.get_by_role("button", name="Deactivate", exact=True).click()
        self.ready(admin, store_name)
        self.expect(admin.locator(".mg-details")).to_contain_text("Inactive")
        for scoped in (staff, manager):
            scoped.reload()
            self.expect(scoped.get_by_role("heading", name="Sign in", exact=True)).to_be_visible()
        admin.get_by_role("button", name="Activate "+store_name, exact=True).click()
        self.ready(admin, "Activate "+store_name)
        admin.get_by_role("button", name="Activate", exact=True).click()
        self.ready(admin, store_name)
        self.expect(admin.locator(".mg-details")).to_contain_text("Active")
        self.go(admin, "Audit", 390)
        af = admin.locator('[data-mg-filter="audit"]')
        af.locator('select[name="store_id"]').select_option(value=str(store_id))
        af.locator('select[name="entity"]').select_option(value="Store")
        with admin.expect_response(is_history) as scoped:
            af.get_by_role("button", name="Apply filters", exact=True).click()
        query = parse_qs(urlsplit(scoped.value.url).query)
        self.assertEqual(query.get("store_id"), [str(store_id)])
        self.assertEqual(query.get("entity"), ["Store"])
        self.ready(admin, "Platform audit")
        audit_rows = admin.locator('[data-mg-table="audit"] tbody tr').filter(has_text=f"Store #{store_id}")
        self.expect(audit_rows).to_have_count(3)
        self.expect(audit_rows.filter(has_text="Created")).to_have_count(1)
        self.expect(audit_rows.filter(has_text="Disabled")).to_have_count(1)
        self.expect(audit_rows.filter(has_text="Enabled")).to_have_count(1)
        self.no_page_overflow(admin)

    def test_admin_mobile_and_desktop_navigation(self):
        page = self.start_role("admin", 390)
        for name in ("Stores", "Users", "Reports", "Audit", "Notifications", "Account"):
            self.go(page, name, 390)
        page.set_viewport_size({"width": 1440, "height": 900})
        self.go(page, "Stores", 1440)
        page.locator('[data-act="mg-store:1"]').click()
        self.ready(page, "AgriGrow Bacolod")
        self.go(page, "Users", 1440)
        page.locator('[data-act="mg-account:2"]').click()
        self.ready(page, "Juan Reyes")
        # Keyboard skip link focuses content without changing the hash route.
        prior_hash = page.evaluate("location.hash")
        page.locator(".skip-link").focus()
        page.keyboard.press("Enter")
        self.expect(page.locator("#main")).to_be_focused()
        self.assertEqual(page.evaluate("location.hash"), prior_hash)

    def test_workspace_shell_breakpoint_focus_and_role_navigation(self):
        """Resize without leaving keyboard focus in a hidden drawer or trigger."""
        role_pages = {
            "manager": ["Overview", "Inventory", "Catalog", "Stock alerts", "Orders",
                        "Suppliers", "Purchase orders", "Reports", "Audit",
                        "Adjustment review", "Store settings", "Staff", "Notifications", "Account"],
            "staff": ["Overview", "Inventory", "Stock alerts", "Orders",
                      "Purchase orders", "Notifications", "Account"],
            "admin": ["Overview", "Stores", "Users", "Reports", "Audit",
                      "Notifications", "Account"],
        }
        for role, allowed in role_pages.items():
            with self.subTest(role=role):
                page = self.start_role(role, 390)
                sidebar = page.locator("#sidebar")
                toggle = page.locator('[data-act="menu"]')
                active = sidebar.locator('[aria-current="page"]')
                close = sidebar.locator(".drawer-close")
                nav_buttons = sidebar.locator('button[data-act^="nav:"]')
                original_route = page.evaluate("location.hash")
                expected_actions = ["nav:" + name for name in allowed]
                self.assertEqual(nav_buttons.evaluate_all(
                    "(buttons) => buttons.map(button => button.dataset.act)"), expected_actions)
                self.expect(sidebar).to_be_hidden()
                self.expect(toggle).to_have_attribute("aria-expanded", "false")
                scope = page.locator(".topbar .scope-label")
                self.expect(scope).to_be_visible()
                self.expect(scope).to_have_text("Platform" if role == "admin" else "AgriGrow Bacolod")

                # Keyboard opens the mobile drawer and the close button becomes
                # its first focus stop. The workspace is inert until closure.
                toggle.focus()
                page.keyboard.press("Enter")
                self.expect(close).to_be_focused()
                self.expect(sidebar).to_have_attribute("aria-modal", "true")
                self.assertTrue(page.locator(".content").evaluate("(el) => el.inert"))
                page.keyboard.press("Shift+Tab")
                self.expect(sidebar.get_by_role("button", name="Sign out")).to_be_focused()
                page.keyboard.press("Tab")
                self.expect(close).to_be_focused()
                self.no_page_overflow(page)

                # The open drawer becomes the persistent sidebar. A disappearing
                # close control must transfer focus to the active desktop item.
                page.set_viewport_size({"width": 1440, "height": 900})
                self.expect(toggle).to_be_hidden()
                self.expect(sidebar).to_be_visible()
                self.expect(active).to_be_focused()
                self.expect(sidebar).not_to_have_attribute("aria-modal", "true")
                self.expect(toggle).to_have_attribute("aria-expanded", "false")
                self.assertFalse(page.locator(".content").evaluate("(el) => el.inert"))
                self.assertFalse(page.locator(".skip-link").evaluate("(el) => el.inert"))
                self.assertEqual(page.evaluate("location.hash"), original_route)
                self.assertAlmostEqual(sidebar.bounding_box()["width"], 260, delta=1)
                rgb = sidebar.evaluate("(el) => getComputedStyle(el).backgroundColor")
                channels = [int(x) for x in re.findall(r"\d+", rgb)[:3]]
                self.assertEqual(len(channels), 3)
                self.assertGreater(min(channels), 220, "Expected a light desktop sidebar")
                self.no_page_overflow(page)

                # A focused noncurrent desktop nav item must not disappear into
                # a closed mobile drawer. Reopen via keyboard; Escape returns focus.
                sidebar.locator('[data-act="nav:Account"]').focus()
                page.set_viewport_size({"width": 768, "height": 900})
                self.expect(sidebar).to_be_hidden()
                self.expect(toggle).to_be_focused()
                page.keyboard.press("Enter")
                self.expect(close).to_be_focused()
                page.keyboard.press("Escape")
                self.expect(toggle).to_be_focused()
                self.expect(sidebar).to_be_hidden()
                self.expect(toggle).to_have_attribute("aria-expanded", "false")
                self.no_page_overflow(page)

                # Even a closed mobile navigation trigger disappears on desktop.
                page.set_viewport_size({"width": 1024, "height": 900})
                self.expect(active).to_be_focused()
                self.expect(toggle).to_be_hidden()
                self.assertEqual(page.evaluate("location.hash"), original_route)
                self.assertEqual(nav_buttons.evaluate_all(
                    "(buttons) => buttons.map(button => button.dataset.act)"), expected_actions)
                self.no_page_overflow(page)

                # Neither a breakpoint transition nor the narrowed desktop
                # layout should steal content focus or lose the scope label.
                main = page.locator("#main")
                main.focus()
                for width in (851, 390, 1440):
                    page.set_viewport_size({"width": width, "height": 900})
                    self.expect(main).to_be_focused()
                    self.expect(scope).to_be_visible()
                    self.assertEqual(page.evaluate("location.hash"), original_route)
                    self.no_page_overflow(page)

    def test_farmer_shell_breakpoint_focus_continuity(self):
        page = self.start_role("farmer", 360)
        desktop = page.locator(".farmer-desktop-nav")
        mobile = page.locator(".farmer-bottom-nav")
        allowed = {"nav:Browse", "nav:Cart", "nav:Orders", "nav:Notifications", "nav:Account"}
        route = page.evaluate("location.hash")
        for nav in (desktop, mobile):
            self.assertEqual(set(nav.locator('button[data-act^="nav:"]').evaluate_all(
                "(buttons) => buttons.map(button => button.dataset.act)")), allowed)
        self.expect(desktop).to_be_hidden()
        self.expect(mobile).to_be_visible()

        # Focus a noncurrent destination without activating it. Preserve both
        # the focused action and current route when switching navigation layouts.
        mobile_order = mobile.locator('[data-act="nav:Orders"]')
        desktop_order = desktop.locator('[data-act="nav:Orders"]')
        mobile_order.focus()
        page.set_viewport_size({"width": 1440, "height": 900})
        self.expect(mobile).to_be_hidden()
        self.expect(desktop_order).to_be_focused()
        self.expect(desktop.locator('[data-act="nav:Browse"]')).to_have_attribute("aria-current", "page")
        self.assertEqual(page.evaluate("location.hash"), route)
        self.no_page_overflow(page)

        page.set_viewport_size({"width": 390, "height": 900})
        self.expect(desktop).to_be_hidden()
        self.expect(mobile_order).to_be_focused()
        self.expect(mobile.locator('[data-act="nav:Browse"]')).to_have_attribute("aria-current", "page")
        self.assertEqual(page.evaluate("location.hash"), route)
        self.no_page_overflow(page)
        page.keyboard.press("Enter")
        self.ready(page, "Order history")
        self.expect(mobile.locator('[data-act="nav:Orders"]')).to_have_attribute("aria-current", "page")
        self.assertNotEqual(page.evaluate("location.hash"), route)

    def test_public_landing_navigation_assets_and_role_entry(self):
        """Public information only, real local assets and authenticated entry."""
        page = self.browser.new_page(viewport={"width": 1440, "height": 900})
        self.addCleanup(page.close)
        errors, api_requests = [], []
        page.on("pageerror", lambda error: errors.append(str(error)))
        self.addCleanup(lambda: self.assertEqual(errors, [], "Uncaught browser errors"))

        def track(request):
            path = urlsplit(request.url).path
            if path.startswith("/api/v1/"):
                api_requests.append((request.method, path, request.headers.get("authorization")))

        page.on("request", track)
        page.goto(self.url)
        heading = page.get_by_role("heading", name="Supply Chain Management System", exact=True)
        modules_heading = page.get_by_role("heading", name="Ten modules, one connected supply chain", exact=True)
        main = page.get_by_role("main")
        self.expect(main).to_have_count(1)
        self.expect(heading).to_be_visible()
        self.expect(main.get_by_role("heading", level=1)).to_have_count(1)
        self.expect(modules_heading).to_be_visible()
        self.expect(page.locator(".landing-module")).to_have_count(10)
        self.expect(page.locator(".landing-step")).to_have_count(5)
        self.expect(page.locator(".landing-benefit")).to_have_count(6)
        forecast = page.locator(".landing-module").filter(has_text="Demand Forecasting")
        self.expect(forecast).to_have_count(1)
        self.expect(forecast).to_contain_text("Planned")
        self.expect(page.locator('input[name="password"], [data-act^="demo:"], #loginform')).to_have_count(0)
        self.assertIsNone(page.evaluate("sessionStorage.getItem('agri_token')"))

        # The original hero, logo and icon assets must all originate from the
        # loopback app, not expired temporary URLs or broken placeholders.
        images = page.locator(".landing-hero-image, .landing-icon img, .landing-brand img")
        self.assertGreaterEqual(images.count(), 18)
        page.wait_for_function("""() => {
          const images = [...document.querySelectorAll(
            '.landing-hero-image, .landing-icon img, .landing-brand img')];
          return images.length >= 18 && images.every(image =>
            image instanceof HTMLImageElement && image.complete &&
            image.naturalWidth > 0 && image.naturalHeight > 0 &&
            new URL(image.src).origin === location.origin);
        }""")
        hero = page.locator(".landing-hero-image")
        self.assertEqual(hero.evaluate("(el) => getComputedStyle(el).objectFit"), "cover")
        self.assertEqual(hero.evaluate("(el) => [el.naturalWidth, el.naturalHeight]"), [1440, 591])
        # Match the draft's 22px glyphs in 44px tiles without distorting the
        # original SVG sources. Every rendered icon occupies its designated slot.
        logo = page.locator(".landing-brand img")
        bounds, tile = logo.bounding_box(), logo.locator("..").bounding_box()
        self.assertAlmostEqual(bounds["width"], 27, delta=1)
        self.assertAlmostEqual(bounds["height"], 27, delta=1)
        self.assertAlmostEqual(tile["width"], 40, delta=1)
        self.assertAlmostEqual(tile["height"], 40, delta=1)
        hero_box = page.locator(".landing-hero").bounding_box()
        image_box = hero.bounding_box()
        self.assertAlmostEqual(hero_box["height"], image_box["height"], delta=1)
        self.assertAlmostEqual(hero_box["width"], image_box["width"], delta=1)
        self.assertAlmostEqual(float(hero.evaluate("(el) => getComputedStyle(el).opacity")), .2)
        icons = page.locator(".landing-icon img")
        self.assertEqual(icons.count(), 16)
        expected_icons = ["shield", "tag", "package", "users", "clip", "cart",
                          "trend", "truck", "bell", "chart", "package", "bell",
                          "clip", "trend", "users", "chart"]
        self.assertEqual([urlsplit(icon.get_attribute("src")).path for icon in icons.all()],
                         [f"/static/landing-{name}.svg" for name in expected_icons])
        for icon in icons.all():
            bounds, tile = icon.bounding_box(), icon.locator("..").bounding_box()
            self.assertAlmostEqual(bounds["width"], 22, delta=1)
            self.assertAlmostEqual(bounds["height"], 22, delta=1)
            self.assertAlmostEqual(tile["width"], 44, delta=1)
            self.assertAlmostEqual(tile["height"], 44, delta=1)
            self.assertAlmostEqual(bounds["x"] + bounds["width"] / 2,
                                   tile["x"] + tile["width"] / 2, delta=1)
            self.assertAlmostEqual(bounds["y"] + bounds["height"] / 2,
                                   tile["y"] + tile["height"] / 2, delta=1)
        for width, height in ((1440, 900), (1024, 768), (768, 900), (390, 844), (360, 640)):
            with self.subTest(width=width, height=height):
                page.set_viewport_size({"width": width, "height": height})
                self.expect(heading).to_be_visible()
                for label in ("Modules", "How it works", "Benefits"):
                    self.expect(page.get_by_role("navigation").get_by_role("link", name=label, exact=True)).to_be_visible()
                self.no_page_overflow(page)

        # The actual links are usable on both desktop and narrow screens;
        # they stay within this public page rather than simulating a login.
        page.set_viewport_size({"width": 1440, "height": 900})
        nav = page.get_by_role("navigation")
        section_links = (
            ("Modules", modules_heading),
            ("How it works", page.get_by_role("heading", name="From stock update to delivery, in five steps", exact=True)),
            ("Benefits", page.get_by_role("heading", name="Built to keep farmers supplied and managers informed", exact=True)),
        )
        for label, target in section_links:
            link = nav.get_by_role("link", name=label, exact=True)
            self.expect(link).to_be_visible()
            href = link.get_attribute("href")
            self.assertTrue(href and href.startswith("#") and href != "#/sign-in")
            link.click()
            self.expect(target).to_be_in_viewport()
            self.assertEqual(page.evaluate("location.hash"), href)
        page.reload()
        self.expect(heading).to_be_visible()
        self.expect(section_links[-1][1]).to_be_in_viewport()

        # Every draft entry action opens the genuine shared sign-in, and
        # browser Back returns to public content with no authenticated data.
        signins = page.locator('a[href="#/sign-in"]')
        self.assertGreaterEqual(signins.count(), 4)
        for index in range(4):
            signins.nth(index).click()
            self.expect(page.get_by_role("heading", name="Sign in", exact=True)).to_be_visible()
            self.assertEqual(page.evaluate("location.hash"), "#/sign-in")
            self.expect(page.locator("#loginform")).to_be_visible()
            page.go_back()
            self.expect(heading).to_be_visible()
        signins.first.click()
        page.reload()
        self.expect(page.get_by_role("heading", name="Sign in", exact=True)).to_be_visible()
        page.get_by_role("link", name="Back to home", exact=True).click()
        self.expect(heading).to_be_visible()
        self.assertEqual(page.evaluate("location.hash"), "#/landing")

        # Guessing a private route cannot create a session or issue protected
        # API reads. The existing sign-in remains the gate for workspace data.
        page.goto(self.url + "/#/inventory")
        self.expect(page.get_by_role("heading", name="Sign in", exact=True)).to_be_visible()
        self.expect(page.locator("#main")).to_have_count(0)
        page.get_by_role("link", name="Back to home", exact=True).click()
        self.expect(heading).to_be_visible()
        self.assertTrue(api_requests, "Expected the initial application configuration request")
        self.assertTrue(all(method == "GET" and path == "/api/v1/config" and bearer is None
                            for method, path, bearer in api_requests),
                        f"Unexpected unauthenticated requests: {api_requests}")
        self.assertIsNone(page.evaluate("sessionStorage.getItem('agri_token')"))

        # Local fixture sign-in still goes through the real auth flow and
        # role-specific route instead of the prototype's hardwired dashboard.
        page.set_viewport_size({"width": 390, "height": 844})
        signins.first.click()
        self.expect(page.locator("#loginform")).to_be_visible()
        page.locator('[data-act="demo:farmer"]').click()
        self.ready(page, "Browse farm supplies")
        self.expect(page.locator(".farmer-bottom-nav")).to_be_visible()
        self.assertEqual(page.evaluate("location.hash"), "#/browse")
        page.reload()
        self.ready(page, "Browse farm supplies")
        self.go(page, "Account", 390)
        page.get_by_role("button", name="Sign out", exact=True).click()
        self.expect(page.get_by_role("heading", name="Sign in", exact=True)).to_be_visible()
        self.assertIsNone(page.evaluate("sessionStorage.getItem('agri_token')"))

    def test_login_and_recovery_responsive_layout(self):
        """Real assets, desktop split, mobile-first form and honest recovery."""
        page = self.browser.new_page(viewport={"width": 1440, "height": 900})
        self.addCleanup(page.close)
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        self.addCleanup(lambda: self.assertEqual(errors, [], "Uncaught browser errors"))
        page.goto(self.url + "/#/sign-in")
        main = page.locator("#loginMain")
        art = page.locator(".login-art")
        photo = art.locator(".login-photo")
        brand_logo = art.locator(".login-brand-logo img")
        form_logo = main.locator(".login-form-logo img")
        email = page.get_by_label("Email address", exact=True)
        password = main.locator('input[name="password"]')
        toggle = page.get_by_role("button", name="Toggle password visibility")
        forgot = page.get_by_role("button", name="Forgot password?", exact=True)
        signin = page.get_by_role("button", name="Sign in", exact=True)
        heading = page.get_by_role("heading", name="Sign in", exact=True)
        self.expect(heading).to_be_visible()
        self.expect(art).to_be_visible()
        self.expect(photo).to_be_visible()
        self.expect(brand_logo).to_be_visible()
        self.expect(form_logo).to_be_visible()
        page.wait_for_function("""() => {
          const images = [document.querySelector('.login-art .login-photo'),
            document.querySelector('.login-art .login-brand-logo img'),
            document.querySelector('#loginMain .login-form-logo img')];
          return images.every(image => image instanceof HTMLImageElement &&
            image.complete && image.naturalWidth > 0 && image.naturalHeight > 0);
        }""")
        self.assertTrue(all(img.evaluate("(el) => new URL(el.src).origin === location.origin")
                            for img in (photo, brand_logo, form_logo)),
                        "The sign-in illustration and logos must be local assets")
        hero_box, form_box = art.bounding_box(), main.bounding_box()
        self.assertAlmostEqual(hero_box["width"], 720, delta=2)
        self.assertAlmostEqual(form_box["width"], 720, delta=2)
        self.assertAlmostEqual(hero_box["x"] + hero_box["width"], form_box["x"], delta=2)
        # The draft photo fills the branding panel; its aspect ratio is
        # maintained by cover cropping rather than distorting the source.
        photo_box = photo.bounding_box()
        self.assertAlmostEqual(photo_box["width"], hero_box["width"], delta=1)
        self.assertAlmostEqual(photo_box["height"], hero_box["height"], delta=1)
        self.assertEqual(photo.evaluate("(el) => getComputedStyle(el).objectFit"), "cover")
        self.assertAlmostEqual(float(photo.evaluate("(el) => getComputedStyle(el).opacity")), .2)
        for image, expected_width, tile_size in ((brand_logo, 60.75, 96), (form_logo, 37.125, 56)):
            bounds = image.bounding_box()
            self.assertAlmostEqual(bounds["width"], expected_width, delta=1)
            self.assertAlmostEqual(bounds["width"], bounds["height"], delta=1)
            tile = image.locator("..").bounding_box()
            self.assertAlmostEqual(tile["width"], tile_size, delta=1)
            self.assertAlmostEqual(tile["height"], tile_size, delta=1)
            self.assertAlmostEqual(bounds["x"] + bounds["width"]/2, tile["x"] + tile_size/2, delta=1)
            self.assertAlmostEqual(bounds["y"] + bounds["height"]/2, tile["y"] + tile_size/2, delta=1)
        self.no_page_overflow(page)

        def in_view(locator):
            self.expect(locator).to_be_visible()
            self.expect(locator).to_be_in_viewport(ratio=1)

        # Use realistic narrow portrait heights, not only a wide desktop-sized
        # viewport scaled down. The primary controls must be above the fold.
        for width, height in ((390, 844), (360, 640)):
            with self.subTest(width=width, height=height):
                page.set_viewport_size({"width": width, "height": height})
                self.assertEqual(page.evaluate("scrollY"), 0)
                for locator in (form_logo, heading, email, password, toggle, forgot, signin):
                    in_view(locator)
                self.no_page_overflow(page)

        # Verify sequential keyboard order, independent of visual CSS layout.
        email.focus()
        for control in (password, toggle, forgot, signin):
            page.keyboard.press("Tab")
            self.expect(control).to_be_focused()
        forgot.focus()
        page.keyboard.press("Enter")
        recovery = page.locator("#recoveryMain")
        self.expect(recovery).to_be_focused()
        self.expect(page.get_by_role("heading", name="Reset your password", exact=True)).to_be_visible()
        self.expect(recovery).to_contain_text("No recovery email can be sent")
        self.expect(recovery.locator("form")).to_have_count(0)
        back = page.get_by_role("button", name="Back to sign in", exact=True)
        in_view(back)
        self.no_page_overflow(page)
        page.keyboard.press("Tab")
        self.expect(back).to_be_focused()
        page.keyboard.press("Enter")
        self.expect(email).to_be_focused()
        self.expect(password).to_have_value("")
        self.expect(recovery).to_have_count(0)
        self.no_page_overflow(page)
        self.assertIsNone(page.evaluate("sessionStorage.getItem('agri_token')"))

    def test_login_native_validation_and_failed_signin_focus(self):
        """Native validation avoids requests; failed responses never authenticate."""
        page = self.browser.new_page(viewport={"width": 360, "height": 640})
        self.addCleanup(page.close)
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        self.addCleanup(lambda: self.assertEqual(errors, [], "Uncaught browser errors"))
        page.goto(self.url + "/#/sign-in")
        self.expect(page.get_by_role("heading", name="Sign in", exact=True)).to_be_visible()
        email = page.get_by_label("Email address", exact=True)
        password = page.locator('#loginform input[name="password"]')
        toggle = page.get_by_role("button", name="Toggle password visibility")
        submit = page.get_by_role("button", name="Sign in", exact=True)
        alert = page.locator("#loginerror")
        posts = []
        pattern = "**/api/v1/auth/sign-in"

        def inspect_signin(route):
            posts.append(route.request.method)
            if len(posts) == 2:
                route.fulfill(status=503, content_type="application/json",
                              body='{"detail":"Synthetic sign-in service failure"}')
            else:
                route.continue_()

        page.route(pattern, inspect_signin)
        original_url = page.url
        submit.click()
        self.expect(email).to_be_focused()
        self.assertTrue(email.evaluate("(el) => el.validity.valueMissing"))
        self.assertEqual(posts, [])
        email.fill("not-an-email")
        password.fill("Synthetic rejected credential")
        submit.click()
        self.expect(email).to_be_focused()
        self.assertTrue(email.evaluate("(el) => el.validity.typeMismatch"))
        self.assertEqual(posts, [])

        # One real, isolated invalid credential attempt against the disposable
        # database. No account creation, no shared fixture or repeated failures.
        address = f"qa-login-{secrets.token_hex(8)}@example.invalid"
        email.fill(address)
        password.fill("")
        submit.click()
        self.expect(password).to_be_focused()
        self.assertTrue(password.evaluate("(el) => el.validity.valueMissing"))
        self.assertEqual(posts, [])
        password.fill("Synthetic rejected credential")
        toggle.click()
        self.expect(password).to_have_attribute("type", "text")
        submit.click()
        self.expect(alert).to_have_text("Invalid credentials")
        self.expect(submit).to_be_enabled()
        self.expect(alert).to_be_focused()
        self.expect(email).to_have_value(address)
        self.expect(password).to_have_value("")
        self.expect(password).to_have_attribute("type", "password")
        self.expect(toggle).to_have_attribute("aria-pressed", "false")
        self.assertEqual(posts, ["POST"])
        self.assertIsNone(page.evaluate("sessionStorage.getItem('agri_token')"))
        self.assertEqual(page.url, original_url)
        self.expect(page.locator("#main")).to_have_count(0)

        # A synthetic service failure is not invalid credentials; keep the
        # user's entry for retry, but re-mask it and return focus to the alert.
        retry_value = "Synthetic retry credential"
        password.fill(retry_value)
        toggle.click()
        self.expect(password).to_have_attribute("type", "text")
        submit.click()
        self.expect(alert).to_have_text("Synthetic sign-in service failure")
        self.expect(submit).to_be_enabled()
        self.expect(alert).to_be_focused()
        self.expect(email).to_have_value(address)
        self.expect(password).to_have_value(retry_value)
        self.expect(password).to_have_attribute("type", "password")
        self.expect(toggle).to_have_attribute("aria-pressed", "false")
        self.assertEqual(posts, ["POST", "POST"])
        self.assertIsNone(page.evaluate("sessionStorage.getItem('agri_token')"))
        self.assertEqual(page.url, original_url)
        self.expect(page.locator("#main")).to_have_count(0)
        self.no_page_overflow(page)
        page.unroute(pattern, inspect_signin)
