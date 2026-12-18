# Supabase setup — AgriGrow SCM v0.3.0

Project: https://lnpawzekulhktogypemj.supabase.co

The FastAPI service talks to Supabase PostgreSQL directly through `DATABASE_URL` (server side). Browsers never query Supabase. All tables live in the private `agrigrow` schema, which is not exposed through the Data API.

## 1. Create or upgrade the schema

Pick one:

- **SQL Editor:** open the project's SQL Editor, paste all of `supabase_schema.sql` and run it.
- **On app start:** run the app once with `AGRIGROW_AUTO_MIGRATE=1` and a `DATABASE_URL` for the `postgres` user.

The script is idempotent. On a new project it creates the schema. On a project that already has the v0.2 tables it adds what v0.3 needs: supplier contact and lead time, product descriptions and preferred suppliers, store contact and hours, user phone and address, multi-line purchase orders (`po_lines`), receipt lines, order events, delivery fields (courier, vehicle, expected date, dispatch time) and the related indexes. Existing rows are kept; old single-line purchase orders are copied into `po_lines`.

## 2. Connect the app

In Supabase, **Connect** shows the connection strings. Use the Session pooler (or Direct connection) string and add `?sslmode=require`:

```
AGRIGROW_DB_BACKEND=supabase
DATABASE_URL=postgresql://postgres.<project-ref>:<password>@<pooler-host>:5432/postgres?sslmode=require
```

Optional:

- The starting password for the four AgriGrow accounts (kaye, symon, asha and sapugay @agrigrow.ph) goes in Supabase, not in the host: in **Table Editor**, schema `agrigrow`, table `settings`, type it in `value` of the `starting_password` row and save. The next page load sets it on the accounts that are still waiting and clears `value`.
- The first time the app starts on an empty `agrigrow` schema, it loads the starting data by itself: three branches, suppliers, products and six months of orders and purchases. Set `AGRIGROW_SEED_DATA=0` to start empty instead. `supabase_seed.sql` holds the same data with no passwords, if you'd rather load it in the SQL Editor.
- Without sample data, run `python bootstrap_admin.py` once to create the first platform admin, then add stores and users from the app.

A separate least-privilege login (`agrigrow_app`) is described at the end of `supabase_schema.sql` if you want the app to run without the `postgres` user.

## 3. Check it

`GET /api/v1/health` returns `{"status":"ok","database":"supabase"}` when the app is connected.

## Hosting

`app.py` exposes the FastAPI `app`, so any Python host works (for example `uvicorn app:app`). Put `DATABASE_URL` in the host's server-side environment settings, never in frontend code or in the repository.
