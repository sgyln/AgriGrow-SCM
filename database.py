"""Database boundary: Supabase PostgreSQL by default; SQLite is explicit local/test mode."""
import os
import sqlite3
from contextlib import contextmanager
from pathlib import Path

PROJECT_URL = "https://lnpawzekulhktogypemj.supabase.co"
SCHEMA = "agrigrow"
# Serialize writes across all workers connected to this database. This is a conservative
# development baseline; replace with consistent per-entity row locking when load tested.
WRITE_LOCK = 735294181

def demo_fallback():
    """On Vercel with no database configured, run on throwaway demo data instead of failing."""
    return bool(os.environ.get("VERCEL") and not os.environ.get("AGRIGROW_DB_BACKEND")
                and not os.environ.get("DATABASE_URL"))

def backend():
    if demo_fallback():
        return "sqlite"
    value = os.environ.get("AGRIGROW_DB_BACKEND", "supabase").lower()
    if value not in ("supabase", "sqlite"):
        raise RuntimeError("AGRIGROW_DB_BACKEND must be supabase or sqlite")
    if value == "sqlite" and (os.environ.get("VERCEL") or os.environ.get("AGRIGROW_ENV") == "production"):
        raise RuntimeError("SQLite is disabled in production")
    return value

class DatabaseIntegrityError(Exception):
    pass

class DatabaseUnavailableError(Exception):
    pass

class Postgres:
    def __init__(self, conn, driver):
        self.conn, self.driver = conn, driver
    def execute(self, sql, args=()):
        # All SQL is developer-authored. Values always use driver parameters.
        statement = sql.replace("?", "%s")
        try:
            return self.conn.execute(statement, args)
        except self.driver.IntegrityError as exc:
            raise DatabaseIntegrityError("Database constraint rejected the operation") from exc
        except self.driver.OperationalError as exc:
            raise DatabaseUnavailableError("Database connection unavailable") from exc

@contextmanager
def transaction(local_path: Path, write=False):
    if backend() == "sqlite":
        c = sqlite3.connect(local_path, timeout=10)
        c.row_factory = sqlite3.Row
        c.execute("PRAGMA foreign_keys=ON")
        try:
            # Make authorization and private reads share a consistent snapshot.
            c.execute("BEGIN IMMEDIATE" if write else "BEGIN")
            yield c
            c.commit()
        except sqlite3.IntegrityError as exc:
            c.rollback()
            raise DatabaseIntegrityError("Database constraint rejected the operation") from exc
        except Exception:
            c.rollback()
            raise
        finally:
            c.close()
        return
    url = os.environ.get("DATABASE_URL")
    if not url:
        raise RuntimeError("Set DATABASE_URL to the Supabase PostgreSQL connection URI (server-side only).")
    try:
        import psycopg
        from psycopg.rows import dict_row
        from psycopg.conninfo import conninfo_to_dict
    except ImportError as exc:
        raise RuntimeError("Install the production dependencies from requirements.txt.") from exc
    params = conninfo_to_dict(url)
    local_ci = (os.environ.get("AGRIGROW_ENV")=="ci" and
                not os.environ.get("VERCEL") and
                params.get("host") in ("127.0.0.1","localhost") and
                params.get("dbname")=="agrigrow_ci")
    if params.get("sslmode", "require") not in ("require", "verify-ca", "verify-full") and not local_ci:
        raise RuntimeError("The Supabase database connection must require TLS.")
    try:
        conn = psycopg.connect(url, sslmode=params.get("sslmode", "require"),
                               row_factory=dict_row, prepare_threshold=None, connect_timeout=10)
    except psycopg.OperationalError as exc:
        raise DatabaseUnavailableError("Database connection unavailable") from exc
    try:
        with conn.transaction():
            if write:
                # Acquire the advisory lock, then check authorization in a fresh
                # statement snapshot even if the database default is changed.
                conn.execute("SET TRANSACTION ISOLATION LEVEL READ COMMITTED, READ WRITE")
            else:
                conn.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
            conn.execute("SET LOCAL search_path TO agrigrow, pg_catalog")
            conn.execute("SET LOCAL statement_timeout TO '15s'")
            if write:
                conn.execute("SELECT pg_advisory_xact_lock(%s)", (WRITE_LOCK,))
            yield Postgres(conn, psycopg)
    except psycopg.OperationalError as exc:
        raise DatabaseUnavailableError("Database connection unavailable") from exc
    finally:
        conn.close()
