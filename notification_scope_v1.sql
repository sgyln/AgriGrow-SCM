-- Versioned owner-run migration for an isolated staging/rehearsal database.
-- Apply after supabase_schema.sql, before enabling this release. Do not apply
-- to production without backup, authorized migration and release readiness.
-- Existing recipient-only order notices stay unchanged; no grants are altered.
BEGIN;
ALTER TABLE agrigrow.notifications ADD COLUMN IF NOT EXISTS stock_store_id bigint
    REFERENCES agrigrow.stores(id);
COMMIT;
