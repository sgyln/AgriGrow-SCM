# AgriGrow SCM — development increment v0.1.0

A runnable, data-backed first increment for a centralized agricultural supply chain platform. It is **not production-ready or a completed 39-screen MVP**. The source is self-contained except Python dependencies.

## Run on Windows (PowerShell)

1. Extract the ZIP. In its `agrigrow-scm` folder, install Python 3.12 or a compatible newer version.
2. Execute:

```powershell
py -3.12 -m venv .venv
.venv\Scripts\python.exe -m pip install -r requirements.txt
.venv\Scripts\python.exe -m uvicorn app:app --host 127.0.0.1 --port 8000
```

Open **http://127.0.0.1:8000**. Interactive API documentation is at **http://127.0.0.1:8000/docs**. Stop using Ctrl+C.

Linux/macOS:

```sh
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
python -m uvicorn app:app --host 127.0.0.1 --port 8000
```

The first launch initializes `agrigrow.db` with synthetic development records. Set `AGRIGROW_DB` to a different local database path if desired. To reset **development data only**, stop the server and remove the SQLite database; the next launch recreates demo records. Never do this with real operational data.

## Demo access

The login screen provides role shortcuts. All accounts use the development password `AgriDemo!2026`.

| Role | Email |
| --- | --- |
| Store manager | manager@demo.test |
| Farmer | farmer@demo.test |
| Staff | staff@demo.test |
| Platform admin | admin@demo.test |
| Second-store manager | manager2@demo.test |

All stores, people, products and monetary transactions in the fixtures are example data rather than actual business records. Do not expose this service to the public: the seed credentials are deliberately known.

## Walkthrough

1. Sign in as farmer. Browse products, search/filter, add items from one store, change quantity, select pickup/manual delivery and offline payment, and submit. View the submitted order.
2. Sign out and sign in as a manager or staff. Confirm the order, mark ready, record handover, and record the payment independently. Reservation converts to an issue exactly once at handover. Cancelling before issue releases the reservation. Managers can post eligible accepted returns.
3. As manager, create a listing or supplier; draft and approve a purchase order; receive goods partially or in full. Only accepted quantities increase stock. Check the movement ledger and audit trail.
4. Open Reports, select date/category filters, inspect sales/stock/procurement data, and export the sales CSV. Platform admin sees aggregate reporting and can create a store.
5. Sign in as second-store manager and confirm first-store private inventory and orders are not listed.

## Architecture

- **Frontend:** semantic HTML, responsive CSS and JavaScript; role-based nav, dialog forms, filters, dashboard charts and tables.
- **Backend:** FastAPI/Pydantic JSON endpoints under `/api/v1`, server-side authentication and authorization, hashed credentials and expiring hashed bearer tokens.
- **Database:** SQLite with foreign keys, unique constraints, check constraints and serialized write transactions. Inventory balances and immutable movement history reconcile. Quantities are integer base packs; monetary values are integer PHP centavos.
- **BI:** synchronous transaction-derived reports, sales grouped by completion date, accepted returns retrospectively reduce original order net sales; current inventory is a snapshot. Date/category filters scope sales, orders, procurement; CSV exports sales only. No forecasts.
- **Source files:** `app.py`, `static/index.html`, `static/style.css`, `static/app.js`, `tests/test_workflows.py`.

The project plan/handoff proposes React + Tailwind, Django/DRF, PostgreSQL, scheduled BI, Docker/Nginx and production deployment. Dependencies for that stack could not be acquired in this environment; the current stack is a **development substitution**, not an approved architectural replacement. Migrate or port the validated workflows to the target stack after Technical Lead approval. Do not treat SQLite single-file deployment as the required PostgreSQL production system.

UX tokens follow the handoff (green #245A42, white surfaces, #F5F7F5 background, muted text). Figma draft node 38:930 was not inspected or measured, so the UI is an original implementation based on written screen requirements, not verified pixel fidelity. Designer review remains necessary.

## Verify

```sh
python -m unittest discover -s tests -v
node --check static/app.js
```

Seven integration tests validate authentication, tenant scope, role access, reservations, concurrent last-stock orders, idempotency, partial/over-receipt handling, lifecycle/payment/return, price snapshots, ledger balance, and basic report/export scope. Tests use an isolated temporary database.

See `IMPLEMENTATION_STATUS.md` for traceability and outstanding release blockers. Browser visual QA, real-device testing, performance/security tests, backup/restore and UAT remain pending.
