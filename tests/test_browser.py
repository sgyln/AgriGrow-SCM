"""Opt-in, real Chromium acceptance smoke tests against a disposable SQLite app.

No remote URL is accepted. No production database or credentials are used.
The workflow explicitly enables these tests; missing Chromium then fails rather
than silently skipping the browser gate.
"""
import os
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
        env.update(AGRIGROW_DB_BACKEND="sqlite", AGRIGROW_ENV="development",
                   AGRIGROW_DB=str(Path(sandbox.name) / "browser.db"))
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
        page.goto(self.url)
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
        for name in ("Orders", "Notifications", "Account", "Browse"):
            self.go(page, name, 360)
        page.set_viewport_size({"width": 1440, "height": 900})
        self.expect(page.locator(".farmer-desktop-nav")).to_be_visible()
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
        page.get_by_role("button", name="View purchase order", exact=True).click()
        self.ready(page, "PO-0001")
        self.expect(page.locator("#main")).to_contain_text("REC-1")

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
