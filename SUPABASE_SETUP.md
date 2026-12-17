# Supabase integration — AgriGrow SCM v0.2.0

Project provided by the owner: https://lnpawzekulhktogypemj.supabase.co

## Design

The FastAPI service remains the application API. The main persistence layer is Supabase-hosted PostgreSQL via a server-side psycopg connection; browsers do not query PostgREST directly. This keeps agricultural supply-chain transactions, role authorization, and idempotency in a single transaction boundary. A transaction-scoped advisory lock serializes writes across processes while the MVP is benchmarked; a future load-tested migration can introduce consistent row-level locking. SQLite is explicitly local-only for reproducible development tests, never a fallback when the Supabase connection is missing.

The URL supplied is the public project endpoint, not a PostgreSQL database connection URI. A real database URI needs the database/pooler host, port, runtime role, and password. Do not put those credentials in source, browser JavaScript, issues, README, or GitHub commits.

## Deployment steps (pending authenticated project access)

1. Inspect Supabase project tables, schema, database health and existing backups. Apply **supabase_schema.sql** in the intended deployment environment through the approved migration workflow (or SQL Editor). It creates the private `agrigrow` schema and 14 tables, indexes, constraints and API-role revocations; no demo accounts or business data. If a schema already exists, inspect before applying; this is an initial migration and not an upgrade of incompatible schemas.
2. Provision the least-privilege database login role `agrigrow_app` with a unique password using a secure database admin workflow. Follow the documented grants at the end of the SQL file. Do not use the database owner or Supabase service-role API key as an application credential. Keep the private schema out of exposed Data API schemas.
3. In Supabase, open **Connect** and select the connection appropriate for the backend (transaction pooler for short-lived/serverless connections, direct/session connection for persistent services as documented). Copy the exact host, username and port. Use TLS; prefer certificate verification when configured. Prepared statements are disabled by the adapter for transaction pooling.
4. In the API deployment's server-side environment settings, set:
   - `AGRIGROW_DB_BACKEND=supabase`
   - `AGRIGROW_ENV=production`
   - `DATABASE_URL` = the real database URI with the restricted runtime credentials; include `sslmode=require` or stricter.
   - `SUPABASE_URL=https://lnpawzekulhktogypemj.supabase.co` (nonsecret project reference; no browser access is required).
5. In a trusted shell configured with the same database URI, install requirements and run `python bootstrap_admin.py` once to create the first platform administrator using a personally chosen password. The script reads the password using a non-echoing prompt. It refuses to create another admin when one already exists.
6. Redeploy/restart the FastAPI service. Check `GET /api/v1/health` for status ok and database supabase; `GET /api/v1/config` must show demo false. Do not publish real transactions until the release gates are satisfied. Use the admin interface to provision farmers, store managers and staff with strong unique passwords.

For serverless hosting, use server-side environment variables (not frontend-exposed prefixes). The repository contains a FastAPI `app` in root `app.py`, the standard Vercel entrypoint; verify a deployment and its runtime settings before claiming production access.

## Verification

- `python -m unittest discover -s tests -v` runs explicit local regression tests with temporary SQLite data.
- `node --check static/app.js` checks frontend syntax.
- The GitHub Actions workflow starts a disposable PostgreSQL 16 service, applies the Supabase SQL with placeholder API roles, tests access denial and restricted runtime-role grants, then tests a competing last-stock order race, fulfillment, sales/export and role access. It never uses the real Supabase project or a production secret.
- Live Supabase schema verification, backup/restore, runtime connection, security advisors, real-device visual QA and UAT remain separate production gates.

Official references:
- https://supabase.com/docs/guides/database/connecting-to-postgres
- https://supabase.com/docs/guides/database/psql
- https://vercel.com/docs/frameworks/backend/fastapi

## Current limitations

The SQL migration is prepared but not yet applied to the owner’s project; the current execution environment has no authenticated Supabase connection and no local PostgreSQL server/psycopg package. The local regression suite does not substitute for a real database gate. Supabase Auth integration, optional forecasting, full multi-line purchase orders, lot allocation, complex fulfillment, password reset and final UAT are still outstanding. This is a development increment, not a go-live approval.
