"""Create the first Supabase-backed platform admin without a hard-coded password."""
import getpass
import sys
from app import db, insert_id, password, valid_email, new_password, string, audit
from database import backend

def main():
    if backend() != "supabase":
        raise SystemExit("Bootstrap only works against the configured Supabase database.")
    email=valid_email(input("Initial administrator email: "))
    name=string(input("Administrator display name: "), "Name")
    secret=new_password(getpass.getpass("Strong password (12+ characters): "))
    if secret != getpass.getpass("Repeat password: "):
        raise SystemExit("Passwords do not match.")
    with db(True) as c:
        if c.execute("SELECT id FROM users WHERE role='admin' LIMIT 1").fetchone():
            raise SystemExit("An admin is already present; use the authenticated admin UI.")
        uid=insert_id(c,"INSERT INTO users(name,email,hash,role,store_id) VALUES(?,?,?,'admin',NULL)",(name,email,password(secret)))
        audit(c,{"name":"Bootstrap"},None,"User",uid,"Initial administrator created")
    print("Initial administrator created. Sign in with your chosen email.")

if __name__ == "__main__":
    main()
