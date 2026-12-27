# Supabase integration — AgriGrow SCM v0.2.0

Project provided by the owner: https://lnpawzekulhktogypemj.supabase.co

## Design

The FastAPI service remains the application API. The main persistence layer is Supabase-hosted PostgreSQL via a server-side psycopg connection; browsers do not query PostgREST directly. This keeps agricultural supply-chain transactions, role authorization, and idempotency in a single transaction boundary. A transaction-scoped advisory lock serializes writes across processes while the MVP is benchmarked; a future load-tested migration can introduce consistent row-level locking. SQLite is explicitly local-only for reproducible development tests, never a fallback when the Supabase connection is missing.

The URL supplied is the public project endpoint, not a PostgreSQL database connection URI. A real database URI needs the database/pooler host, port, runtime role, and password. Do not put those credentials in source, browser JavaScript, issues, README, or GitHub commits.

## Deployment steps (initial schema verified; runtime connection pending)

1. The initial migration was applied to the owner’s Supabase project on 17 December 2026: 14 private tables and denial of anonymous/authenticated reads were observed. For a new isolated staging environment, inspect existing tables, schema, database health and backups before applying **supabase_schema.sql** through the approved migration workflow (or SQL Editor). It creates the private `agrigrow` schema and 14 tables, indexes, constraints and API-role revocations; no demo accounts or business data. If a schema already exists, inspect before applying; this is an initial migration and not an upgrade of incompatible schemas.
   **Versioned upgrade:** Apply `notification_scope_v1.sql` as the schema owner on an isolated staging/rehearsal database after the initial schema, before starting the current development build. It adds a nullable stock-notice store foreign key; existing recipient-only notices remain compatible. It is repeat-safe and does not change grants. The service deliberately fails startup if the column is absent. Rehearse and verify the migration, backup and rollout before any production change; this development task has not applied it to the live project.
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
- Initial live schema verification passed. Backup/restore, live runtime connection, security advisors, real-device visual QA and UAT remain separate production gates.

Official references:
- https://supabase.com/docs/guides/database/connecting-to-postgres
- https://supabase.com/docs/guides/database/psql
- https://vercel.com/docs/frameworks/backend/fastapi

## Current limitations

The initial schema is applied, but the restricted runtime login and server-side connection are not configured. Local and disposable PostgreSQL CI tests do not substitute for production connectivity and acceptance gates. Signed-in password rotation is implemented; forgotten-password recovery and Supabase Auth integration are not. Optional forecasting, full multi-line purchase orders, lot allocation, complex fulfillment and final UAT remain outstanding. This is a development increment, not a go-live approval.
