# AgriGrow SCM v0.3.0

A supply chain management system for farmers and agricultural stores: products, inventory, suppliers, purchase orders, customer orders, delivery, demand forecasting, reports and user management, with a role-based web interface built from the "AgriGrow SCM - UI Design" Figma file.

- **Backend:** FastAPI (`app.py`), JSON API under `/api/v1`.
- **Database:** Supabase PostgreSQL (private `agrigrow` schema, `supabase_schema.sql`), or SQLite for local runs.
- **Frontend:** plain HTML, CSS and JavaScript in `static/` (no build step).

## Run it locally (SQLite, sample data)

Python 3.12 or newer.

Windows (PowerShell):

```powershell
py -3.12 -m venv .venv
.venv\Scripts\python.exe -m pip install -r requirements.txt
$env:AGRIGROW_DB_BACKEND = "sqlite"
.venv\Scripts\python.exe -m uvicorn app:app --host 127.0.0.1 --port 8000
```

Linux / macOS:

```sh
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
AGRIGROW_DB_BACKEND=sqlite python -m uvicorn app:app --host 127.0.0.1 --port 8000
```

Open http://127.0.0.1:8000. The first start creates `agrigrow.db` with the AgriGrow starting data (three branches, suppliers, products and six months of orders). Delete `agrigrow.db` to start over. API docs are at http://127.0.0.1:8000/docs.

## Run it on your Supabase database

1. In Supabase, open **Connect** and copy the database connection string (Session pooler or Direct), with your database password.
2. Start the app with these environment variables:

```sh
AGRIGROW_DB_BACKEND=supabase
DATABASE_URL="postgresql://postgres.<project-ref>:<password>@<pooler-host>:5432/postgres?sslmode=require"
AGRIGROW_AUTO_MIGRATE=1   # creates or upgrades the agrigrow schema on start
AGRIGROW_SEED_DATA=0      # optional: don't load the starting data into an empty database
python -m uvicorn app:app --host 127.0.0.1 --port 8000
```

`supabase_schema.sql` is safe to run again: it creates the schema on a new project and upgrades a v0.2 schema in place. You can also paste it into the Supabase SQL Editor instead of using `AGRIGROW_AUTO_MIGRATE`. See [SUPABASE_SETUP.md](SUPABASE_SETUP.md).

## Accounts

The starting data includes four accounts. They share one starting password, which is never in the code or the starting data. You set it in Supabase:

1. Open **Table Editor**, choose the `agrigrow` schema and open the `settings` table.
2. In the `starting_password` row, type the password in `value` and save.
3. Reload the sign-in page. AgriGrow sets the password on the four accounts and clears `value`, so it isn't kept as text.

Until then, the sign-in page says the accounts are waiting for their starting password. Each person can change their password under Profile afterwards. For local development with SQLite, `AGRIGROW_SEED_PASSWORD` in the environment does the same job.

| Role | Email | Sees |
| --- | --- | --- |
| Store manager | kaye@agrigrow.ph | Everything for AgriGrow Bacolod |
| Store staff | symon@agrigrow.ph | Orders, delivery, receiving, stock, forecast |
| Farmer | asha@agrigrow.ph | Shop, cart, own orders and tracking |
| Platform admin | sapugay@agrigrow.ph | All stores, all users, platform reports |

The other farmers in the order history are counter customers without an online account.

## Modules (Figma screens)

| Screen | Route | What works |
| --- | --- | --- |
| Landing page | `#/` | Modules, how it works, benefits, sign in |
| Login | `#/login` | Email and password |
| Dashboard | `#/dashboard` | Stock alerts, pending orders, open POs, 14-day sales chart, top products; separate farmer and admin dashboards |
| Products | `#/products` | Catalog by category, add and edit products, preferred supplier, CSV export |
| Inventory | `#/inventory` | Stock levels, low and out-of-stock filters, stock in/out with reason, per-product history, recent movements |
| Suppliers | `#/suppliers` | Directory, add and edit, supplier page with POs, products, spend and rejections |
| Purchase orders | `#/purchase-orders` | Multi-line POs, draft, approve, partial or full receiving with rejected units and lot/expiry |
| Customer orders | `#/orders` | Status tabs, order tracking timeline, confirm, pack, dispatch, deliver or hand over, payment, cancel, return |
| Delivery | `#/delivery` | For dispatch, out for delivery, delivered and delayed; record courier, vehicle and expected date |
| Demand forecast | `#/forecast` | Next-month forecast from 30 and 90-day sales, suggested order quantities, seasonal outlook, one-click PO |
| Reports & analytics | `#/reports` | Sales, procurement, inventory and fulfilment; monthly sales vs procurement chart; filters; CSV export |
| User management | `#/users` | Add, enable and disable accounts; role permissions |
| Farmer shop | `#/shop`, `#/cart` | Browse by store and category, product page, cart, checkout for pickup or delivery |
| Also | | Stores (admin), store settings, notifications, profile, activity log |

## Tests

```sh
AGRIGROW_DB_BACKEND=sqlite python -m unittest discover -s tests
node --check static/app.js
```

`tests/test_postgres.py` runs against a disposable local PostgreSQL database when `AGRIGROW_TEST_POSTGRES_URL` points at a loopback database named `agrigrow_ci`.
