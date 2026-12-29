# AgriGrow SCM — development increment v0.2.0

A runnable, data-backed first increment for a centralized agricultural supply chain platform. It is **not production-ready or a completed 39-screen MVP**. The source is self-contained except Python dependencies.

## Primary database: Supabase PostgreSQL

Target project: https://lnpawzekulhktogypemj.supabase.co

The API now defaults to Supabase PostgreSQL and fails closed without a server-side `DATABASE_URL`. Apply `supabase_schema.sql`, provision a restricted database login, configure hosting secrets and bootstrap the first admin using the instructions in [SUPABASE_SETUP.md](SUPABASE_SETUP.md). The initial live private schema migration is verified; the application’s restricted runtime connection is not yet configured. Do not expose live workflows before the production gates.

## Multi-line purchasing development preview

[Purchasing v2 contract](PURCHASING_V2_CONTRACT.md) documents the proposed multi-line procurement model, identity/role rules, receipt integrity and release gates. [procurement_v2_preview.sql](procurement_v2_preview.sql) is an owner-only, one-shot compatibility rehearsal for the dedicated disposable PostgreSQL CI database. It does not enable a new API or screen, synchronize future purchases or grant access. Do not apply it to the live Supabase project or as part of normal schema setup. Existing single-line procurement and BI remain unchanged. [purchasing_v2.py](purchasing_v2.py) is a tested pure projection of complete already-authorized header/line/receipt/ledger records with derived header status and manager-only exact centavo cost. It also includes guarded disposable-CI-only detail loading, atomic keyed draft creation and all-line approval, rehearsing consistent PostgreSQL reads/writes and fresh session/store/role checks. These are not connected to a runtime API or UI, and no migration/cutover or permission expansion is enabled. Existing single-line paths remain the only operational workflows.

## Run the explicit local development demo on Windows (PowerShell)

1. Clone this repository or extract the ZIP, then install Python 3.12 or a compatible newer version.
2. Execute:

```powershell
$env:AGRIGROW_DB_BACKEND = "sqlite"
$env:AGRIGROW_ENV = "development"
py -3.12 -m venv .venv
.venv\Scripts\python.exe -m pip install -r requirements.txt
.venv\Scripts\python.exe -m uvicorn app:app --host 127.0.0.1 --port 8000
```

Open **http://127.0.0.1:8000**. Interactive API documentation is at **http://127.0.0.1:8000/docs**. Stop using Ctrl+C.

Linux/macOS:

```sh
export AGRIGROW_DB_BACKEND=sqlite
export AGRIGROW_ENV=development
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
python -m uvicorn app:app --host 127.0.0.1 --port 8000
```

In local demo mode only, the first launch initializes `agrigrow.db` with synthetic development records. Set `AGRIGROW_DB` to a different local database path if desired. To reset **development data only**, stop the server and remove the SQLite database; the next launch recreates demo records. Never do this with real operational data.

## Demo access

Open the public landing at / and select Sign in, or visit /#/sign-in directly. The local login screen provides role shortcuts. Demo accounts are never seeded in Supabase and the demo login endpoint is disabled there.

| Role | Email |
| --- | --- |
| Store manager | manager@demo.test |
| Farmer | farmer@demo.test |
| Staff | staff@demo.test |
| Platform admin | admin@demo.test |
| Second-store manager | manager2@demo.test |

All local fixtures are synthetic. Do not expose the local demo service to the public.

## Walkthrough

1. Sign in as farmer. Browse products, search/filter, add items from one store, change quantity, select pickup/manual delivery and offline payment, and submit. View the submitted order.
2. Sign out and sign in as a manager or staff. Confirm the order, mark ready, record handover, and record the payment independently. Reservation converts to an issue exactly once at handover. Cancelling before issue releases the reservation. Managers can post eligible accepted returns.
3. As manager, create a listing or supplier; draft and approve a purchase order; receive goods partially or in full. Only accepted quantities increase stock. Check the movement ledger and Audit: select scoped entity/action/actor or UTC date filters, page through the read-only history, and open individual authorized events.
4. Open Reports, select date/category filters, inspect sales/stock/procurement and stock-movement data, and export scoped sales, order-status counts, procurement status/quantity, current inventory or movement CSV. Platform admin sees aggregate reporting, can narrow reports to a registered store, and can create a store.
5. Sign in as second-store manager and confirm first-store private inventory and orders are not listed.

## Architecture

- **Frontend:** semantic HTML, responsive CSS and JavaScript; role-based nav, dialog forms, filters, dashboard charts and tables.
- **Backend:** FastAPI/Pydantic JSON endpoints under `/api/v1`, server-side authentication and authorization, hashed credentials and expiring hashed bearer tokens.
- **Database:** Supabase PostgreSQL via a private schema and transactional server connection; SQLite only for explicit local tests. Foreign keys, uniqueness, checks and transactional write serialization. Inventory balances and immutable movement history reconcile. Quantities are integer base packs; monetary values are integer PHP centavos.
- **BI:** synchronous transaction-derived reports, sales grouped by completion date, accepted returns retrospectively reduce original order net sales; current inventory is a snapshot. Date/category filters scope sales, orders, procurement and posted stock movements; administrators can narrow by store. CSV exports sales, order-status counts (by UTC order creation date and current status), procurement counts and ordered/accepted/outstanding listing units (by UTC PO creation date and current status, without unit conversion), stock movement summaries (grouped by category, unit and movement type), and current inventory (manager listing stock positions, admin category counts; dates do not limit the active-listing snapshot). No forecasts.
- **Source files:** `app.py`, `static/index.html`, `static/style.css`, `static/app.js`, `tests/test_workflows.py`.

The proposed React/Tailwind and Django/DRF frontend/API have not been ported. The application retains the existing FastAPI and JavaScript implementation while aligning the database target with PostgreSQL through Supabase. Final technical, design, security and UAT approvals remain pending.

UX tokens follow the handoff (green #245A42, white surfaces, #F5F7F5 background, muted text). The original Figma draft is now accessible; node 38:930 is the landing Benefits section, and Dashboard (2:26) and Login (10:349) were also inspected. See SCREEN_COVERAGE.md for the 12 draft frame references. The light 260px store/admin shell and compact scope header reflect the draft Dashboard geometry; responsive keyboard navigation preserves role routes and current store visibility. Sign-in/recovery now use the original Login-frame logo and agricultural photo locally; the phone-first form preserves real credential and recovery states. The manager Overview prioritizes actual active listings, stock alerts, pending order/approved or partial PO counts and actionable tables before existing period analytics. Staff Overview also uses active-only inventory, actual pending orders and approved/partial PO receipt tasks, with independent unavailable/empty states and no manager-only report/approval controls or PO costs. Platform-admin Overview now shows a point-in-time database connectivity result, registered/active/inactive store counts and detail navigation, and independently validated authorized aggregate analytics. Failed sources do not masquerade as zero data; a passing connectivity check is not historical uptime or staging verification. The public landing now follows the original Landing Page draft (37:849) with locally served hero and icons, responsive module/benefit/workflow sections, public navigation and real sign-in; conditional forecasting is explicitly planned. Guests see no private data or demo sign-in shortcuts until they open the sign-in form (local configuration only). Existing authenticated users return to their role workspace. The original Inventory Management draft (2:215) guides Inventory and Stock alerts: store-wide status cards filter real scoped listing rows, preserve canonical-unit quantities and reserve/available balances, and distinguish empty/filtered-empty from invalid or unavailable data. Catalog list reads share snapshot validation. Managers retain stock adjustment actions; staff remain read-only. Lot/expiry/acknowledgement and unsupported warehouse/location fields are not fabricated. Purchase Orders follows the reviewed draft queue layout with real scoped Open/Draft/Overdue/Received counts, supplier/status/search/ETA/timing filters, ordered/accepted/outstanding quantities, Philippine-date overdue indicators and exact manager-only cost; invalid responses show Retry. Unsupported confirmation/transit/creator/receipt-date fields are omitted. Multi-line PO workflows and full staging acceptance remain pending. Supplier management has scoped active/registered and open/delayed purchase counts, responsive contact/status search and per-supplier PO follow-up. On-time delivery performance is unavailable from current list data. PO read failure preserves valid supplier edit/detail access and shows Retry rather than false counts; invalid supplier snapshots fail closed. Supplier scorecard and actual delivery history metrics remain conditional. The Products draft (7:207) informs the store catalog: actual product/category counts, inclusive exact PHP price filters, listing/stock status separation, reserved/available quantities and explicit manager acknowledgement before deactivation. Missing supplier links and creation-month data are unavailable, not zero; invalid prices or malformed/cross-store detail/form reads prevent stale actionable rows. Existing role and ambiguous-write review controls remain. Descriptions, photos, import, identity edits and pack conversion remain unsupported. Customer Orders & Tracking (4:280) guides the store queue: real status shortcuts, intersecting filters, task-priority table and selectable tracking preview using recorded milestone times only. The queue retains independent payment and fulfillment, omits customer contacts/addresses, and validates scoped order snapshots and reconciled lines on list/detail/action routes. Invalid date ranges or malformed responses remove stale actionable results. No dispatch, transit, delivery staff or intermediate timestamps are inferred. Farmer order history retains its own scope and layout. Delivery (7:573) informs the supported manual delivery lens within Orders: real Ready and Philippine-day Completed handover counts, unavailable transit/delay, recorded completion time, and explicit confirmation before a fresh Delivery handover. The existing same-key recovery and payment independence remain; separate dispatch, carrier/staff, GPS, proof and delayed-event functionality is not fabricated. The original SVG is reused across authenticated shells. The broader UI remains an original implementation based on written screen requirements; full rendered-screen comparison and designer review remain necessary. Prototype sample metrics are not live data.

Reports & Analytics now presents scoped report-family cards, actual monthly net sales (latest six activity months; full accessible source table), current listings, period PO counts and order/movement detail plus sales, order-status, procurement status/quantity, movement and current inventory CSV. Order-status and procurement exports use the exact authorized report aggregations and applied filters, not unsubmitted edits or dashboard rows. Procurement totals combine recorded listing units without pack or weight conversion and contain no costs or supplier details. Unsupported supplier scorecard, monthly procurement currency, forecast and PDF export are clearly unavailable. Core malformed report data fails closed; the read-only order, procurement and inventory CSV endpoints retain existing role and store scope. Inventory snapshot export uses fresh active listing quantities in the manager’s store or category-only counts for the administrator, regardless of report dates, not manager-local table search/status refinements.

## Verify

```sh
python -m unittest discover -s tests -v
node --check static/app.js
```

The local workflow and QA regression tests validate authentication, tenant scope, role access, reservations, concurrent last-stock orders, idempotency, partial/over-receipt handling, lifecycle/payment/return, price snapshots, ledger balance, and basic report/export scope. Local tests use an isolated temporary database. GitHub CI additionally runs a disposable PostgreSQL integration and real Chromium role/responsive workflows; no live Supabase test is claimed.

See `IMPLEMENTATION_STATUS.md` and `DELIVERY_PLAN.md` for traceability and release blockers. Browser visual QA, real-device testing, performance/security tests, backup/restore and UAT remain pending.
