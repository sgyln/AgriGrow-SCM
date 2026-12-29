"""Pre-activation v2 purchase-order projection and disposable CI rehearsal.

The pure projection consumes complete, consistently read, already-authorized
database records. The isolated read, draft and approval helpers below use an explicitly
supplied disposable PostgreSQL connection; none opens a connection,
changes privileges or exposes an API. Write helpers operate on synthetic
records only in the dedicated CI database. No runtime activation is authorized.
"""
import datetime as dt
import re
import json
from contextlib import contextmanager
from collections.abc import Mapping

MAX_FIELD = 2_147_483_647  # Existing API integer bound.
MAX_SAFE = 9_007_199_254_740_991  # Exact JSON integer for current browser clients.

_DATE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}")
_TIMESTAMP = re.compile(
    r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}"
    r"(?:\.[0-9]{1,6})?(?:Z|\+00:00)"
)


class ProjectionError(ValueError):
    """An invalid or unavailable complete purchase-order projection."""


def _check(condition):
    if not condition:
        # Never include raw identifiers, record payloads, credentials or cost.
        raise ProjectionError("Purchase order snapshot unavailable or inconsistent")


def _record(value):
    _check(isinstance(value, Mapping))
    return value


def _int(value, minimum=1, maximum=MAX_FIELD):
    _check(type(value) is int and minimum <= value <= maximum)
    return value


def _text(value, required=False):
    _check(type(value) is str and len(value) <= 500 and
           (not required or bool(value.strip())))
    return value


def _date(value, optional=False):
    if optional and type(value) is str and value == "":
        return value
    _check(type(value) is str and _DATE.fullmatch(value) is not None)
    try:
        dt.date.fromisoformat(value)
    except ValueError:
        raise ProjectionError("Purchase order snapshot unavailable or inconsistent") from None
    return value


def _timestamp(value):
    _check(type(value) is str and _TIMESTAMP.fullmatch(value) is not None)
    try:
        dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        raise ProjectionError("Purchase order snapshot unavailable or inconsistent") from None
    return value


def _index(collection, key):
    """Validates sequence shape, key presence/type and unique identity."""
    _check(isinstance(collection, (list, tuple)))
    result = {}
    for record in collection:
        record = _record(record)
        identifier = _int(record.get(key))
        _check(identifier not in result)
        result[identifier] = record
    return result


def _same_id(record, key, expected):
    _check(_int(record.get(key)) == expected)


def project_purchase_order(*, role, store_id, header_id, header, supplier,
                           memberships, lines, listings, receipts, movements):
    """Return an explicit allowlisted view of one complete authorized v2 header.

    IDs and source quantities/costs must satisfy the current v1 field bound;
    derived totals (including rejected attempts and manager ordered costs)
    must be exactly representable browser integers. Staff can omit costs in
    the input; supplied cost and unrelated columns never enter staff output.
    Header and v1 line IDs are distinct namespaces even if values coincide.
    Reject any incomplete/contradictory input, never return a partial view.
    """
    _check(type(role) is str and role in ("manager", "staff"))
    store_id, header_id = _int(store_id), _int(header_id)
    header, supplier = _record(header), _record(supplier)
    _same_id(header, "id", header_id)
    _same_id(header, "store_id", store_id)
    supplier_id = _int(header.get("supplier_id"))
    _same_id(supplier, "id", supplier_id)
    _same_id(supplier, "store_id", store_id)
    supplier_name = _text(supplier.get("name"), required=True)
    eta, created = _date(header.get("eta")), _timestamp(header.get("created"))
    _check("legacy_po_id" in header)
    legacy = header["legacy_po_id"]
    if legacy is not None:
        legacy = _int(legacy)

    membership_by_po = _index(memberships, "po_id")
    line_by_id = _index(lines, "id")
    listing_by_id = _index(listings, "id")
    receipt_by_id = _index(receipts, "id")
    movement_by_id = _index(movements, "id")
    _check(bool(membership_by_po) and set(membership_by_po) == set(line_by_id))
    if legacy is not None:
        _check(set(membership_by_po) == {legacy} and
               _int(membership_by_po[legacy].get("line_no")) == 1)

    line_numbers = set()
    listing_ids = set()
    for po_id, link in membership_by_po.items():
        _same_id(link, "header_id", header_id)
        _same_id(link, "store_id", store_id)
        _same_id(link, "supplier_id", supplier_id)
        listing_id = _int(link.get("listing_id"))
        line_no = _int(link.get("line_no"))
        _check(line_no not in line_numbers and listing_id not in listing_ids)
        line_numbers.add(line_no)
        listing_ids.add(listing_id)
        line = line_by_id[po_id]
        _same_id(line, "store_id", store_id)
        _same_id(line, "supplier_id", supplier_id)
        _same_id(line, "listing_id", listing_id)
        _check(_date(line.get("eta")) == eta and _timestamp(line.get("created")) == created)
    _check(listing_ids == set(listing_by_id))
    for listing in listing_by_id.values():
        _same_id(listing, "store_id", store_id)

    receipts_by_po = {po_id: [] for po_id in line_by_id}
    for rid, receipt in receipt_by_id.items():
        po_id = _int(receipt.get("po_id"))
        _check(po_id in receipts_by_po)
        receipts_by_po[po_id].append((rid, receipt))

    # All movements must be accounted for by one exact, accepted receipt.
    movements_by_source = {}
    for mid, movement in movement_by_id.items():
        source = _text(movement.get("source"), required=True)
        _check(source not in movements_by_source)
        movements_by_source[source] = (mid, movement)
    used_sources = set()

    projected_lines = []
    statuses = set()
    ordered_cost = 0
    for po_id, link in membership_by_po.items():
        line = line_by_id[po_id]
        listing_id = link["listing_id"]
        listing = listing_by_id[listing_id]
        qty = _int(line.get("qty"))
        received = _int(line.get("received"), 0, qty)
        status = line.get("status")
        _check(type(status) is str and status in ("Draft", "Approved", "Partial", "Received"))
        history = []
        accepted_running = rejected_total = 0
        # Receipt IDs represent posting order under the existing writer lock.
        for rid, receipt in sorted(receipts_by_po[po_id]):
            accepted = _int(receipt.get("accepted"), 0)
            rejected = _int(receipt.get("rejected"), 0)
            _check(0 < accepted + rejected <= qty - accepted_running)
            accepted_running += accepted
            rejected_total = _int(rejected_total + rejected, 0, MAX_SAFE)
            lot = _text(receipt.get("lot"))
            expiry = _date(receipt.get("expiry"), optional=True)
            reason = _text(receipt.get("reason"), required=rejected > 0)
            receipt_created = _timestamp(receipt.get("created"))
            source = f"REC-{rid}"
            movement_id = None
            if accepted:
                _check(source in movements_by_source)
                movement_id, movement = movements_by_source[source]
                _same_id(movement, "listing_id", listing_id)
                _check(movement.get("kind") == "Receipt")
                _check(_int(movement.get("delta")) == accepted)
                _timestamp(movement.get("created"))
                used_sources.add(source)
            else:
                _check(source not in movements_by_source)
            history.append({
                "id": rid, "accepted": accepted, "rejected": rejected,
                "lot": lot, "expiry": expiry, "reason": reason,
                "created": receipt_created, "movement_id": movement_id,
            })
        _check(received == accepted_running)
        if status in ("Draft", "Approved"):
            _check(not history and received == 0)
        elif status == "Partial":
            _check(bool(history) and received < qty)
        else:
            _check(bool(history) and received == qty)
        statuses.add(status)

        item = {
            "id": po_id, "line_no": link["line_no"], "listing_id": listing_id,
            "sku": _text(listing.get("sku"), required=True),
            "product": _text(listing.get("name"), required=True),
            "unit": _text(listing.get("unit"), required=True),
            "qty": qty, "received": received, "outstanding": qty - received,
            "status": status, "rejected_total": rejected_total,
            "receipt_history": list(reversed(history)), "history_reconciled": True,
        }
        if role == "manager":
            cost = _int(line.get("cost"), 0)
            line_cost = _int(cost * qty, 0, MAX_SAFE)
            ordered_cost = _int(ordered_cost + line_cost, 0, MAX_SAFE)
            item.update(cost=cost, ordered_cost=line_cost)
        projected_lines.append(item)
    _check(used_sources == set(movements_by_source))
    _check("Draft" not in statuses or statuses == {"Draft"})

    # Derive state from every verified line; never infer counts or aggregate
    # unlike units. A reject-only Partial line still has outstanding quantity.
    if len(statuses) == 1:
        header_status = next(iter(statuses))
    else:
        header_status = "Partial"
    result = {
        "id": header_id, "store_id": store_id, "supplier_id": supplier_id,
        "supplier": supplier_name, "eta": eta, "created": created,
        "legacy_po_id": legacy, "status": header_status,
        "line_count": len(projected_lines),
        "completed_line_count": sum(line["status"] == "Received" for line in projected_lines),
        "lines": sorted(projected_lines, key=lambda line: line["line_no"]),
    }
    if role == "manager":
        result["ordered_cost"] = ordered_cost
    return result


def _load_purchase_snapshot(cur, role, store_id, header_id):
    """Read all associations of a selected scoped header and project them.

    Private query helper: caller must already have revalidated authorization
    in the same consistent transaction. Fetch association rows independently
    of their denormalized scope so inconsistent records cannot be hidden by
    filtering. No arbitrary caller input becomes SQL text.
    """
    _check(role in ("manager", "staff"))
    store_id, header_id = _int(store_id), _int(header_id)
    header = cur.execute(
        """SELECT id, store_id, supplier_id, eta, created, legacy_po_id
           FROM agrigrow.po_headers_v2 WHERE id=%s AND store_id=%s""",
        (header_id, store_id)).fetchone()
    _check(header is not None)
    supplier = cur.execute(
        """SELECT id, store_id, name FROM agrigrow.suppliers
           WHERE id=%s AND store_id=%s""",
        (header["supplier_id"], store_id)).fetchone()
    memberships = cur.execute(
        """SELECT header_id, po_id, store_id, supplier_id, listing_id, line_no
           FROM agrigrow.po_header_lines_v2 WHERE header_id=%s""",
        (header_id,)).fetchall()
    # Fixed role-specific select list. Staff never fetches financial fields.
    cost = ", p.cost" if role == "manager" else ""
    lines = cur.execute(
        """SELECT p.id, p.store_id, p.supplier_id, p.listing_id, p.qty,
                  p.received, p.status, p.eta, p.created""" + cost + """
           FROM agrigrow.pos p JOIN agrigrow.po_header_lines_v2 l ON l.po_id=p.id
           WHERE l.header_id=%s""", (header_id,)).fetchall()
    listings = cur.execute(
        """SELECT p.id, p.store_id, p.sku, p.name, p.unit
           FROM agrigrow.listings p JOIN agrigrow.po_header_lines_v2 l
             ON l.listing_id=p.id WHERE l.header_id=%s""",
        (header_id,)).fetchall()
    receipts = cur.execute(
        """SELECT r.id, r.po_id, r.accepted, r.rejected, r.lot, r.expiry, r.reason, r.created
           FROM agrigrow.receipts r JOIN agrigrow.po_header_lines_v2 l
             ON l.po_id=r.po_id WHERE l.header_id=%s""",
        (header_id,)).fetchall()
    movements = cur.execute(
        """SELECT m.id, m.listing_id, m.delta, m.kind, m.source, m.created
           FROM agrigrow.movements m JOIN agrigrow.receipts r
             ON m.source='REC-' || CAST(r.id AS text)
           JOIN agrigrow.po_header_lines_v2 l ON l.po_id=r.po_id
           WHERE l.header_id=%s""",
        (header_id,)).fetchall()
    return project_purchase_order(
        role=role, store_id=store_id, header_id=header_id, header=header,
        supplier=supplier, memberships=memberships, lines=lines,
        listings=listings, receipts=receipts, movements=movements)


MAX_DRAFT_LINES = 50  # Conservative preview limit, subject to staging load review.
DRAFT_OPERATION = "po-v2-create-preview"


@contextmanager
def _preview_transaction(conn, *, session_digest, user_id, role, store_id, write=False):
    """Own a guarded transaction; no connection opening or permission changes."""
    import os
    _check(os.environ.get("AGRIGROW_ENV") == "ci" and not os.environ.get("VERCEL"))
    _check(type(role) is str and role in ("manager", "staff"))
    _check(not write or role == "manager")
    _int(user_id)
    _int(store_id)
    _check(type(session_digest) is str and
           re.fullmatch(r"[a-f0-9]{64}", session_digest) is not None)

    import psycopg
    from psycopg.pq import TransactionStatus
    from psycopg.rows import dict_row
    from fastapi import HTTPException
    from app import session_user
    from database import WRITE_LOCK

    _check(isinstance(conn, psycopg.Connection) and not conn.closed and
           conn.autocommit and conn.info.host in ("127.0.0.1", "localhost") and
           conn.info.hostaddr in ("127.0.0.1", "::1") and
           conn.info.dbname == "agrigrow_ci" and
           conn.info.transaction_status == TransactionStatus.IDLE)

    class SessionCursor:
        def __init__(self, cursor):
            self.cursor = cursor

        def execute(self, sql, args=()):
            return self.cursor.execute(sql.replace("?", "%s"), args)

    try:
        with conn.transaction():
            with conn.cursor(row_factory=dict_row) as cur:
                if write:
                    # Match the existing serialized writer's isolation and lock
                    # order. Recheck session only after acquiring the lock.
                    cur.execute("SET TRANSACTION ISOLATION LEVEL READ COMMITTED, READ WRITE")
                else:
                    cur.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
                cur.execute("SET LOCAL search_path TO agrigrow, pg_catalog, pg_temp")
                cur.execute("SET LOCAL statement_timeout TO '15s'")
                scope = cur.execute("SELECT current_database() AS db").fetchone()
                _check(scope["db"] == "agrigrow_ci")
                if write:
                    cur.execute("SELECT pg_advisory_xact_lock(%s)", (WRITE_LOCK,))
                adapter = SessionCursor(cur)
                current = session_user(adapter, session_digest)
                _check((current["id"], current["role"], current["store_id"]) ==
                       (user_id, role, store_id))
                yield cur, adapter, current
    except (psycopg.Error, HTTPException, json.JSONDecodeError):
        raise ProjectionError("Purchase order snapshot unavailable or inconsistent") from None


def load_preview_purchase_order(conn, *, session_digest, user_id, role, store_id, header_id):
    """Owner-only disposable CI read rehearsal; not an application/API entry point."""
    _int(header_id)
    with _preview_transaction(conn, session_digest=session_digest, user_id=user_id,
                              role=role, store_id=store_id) as (cur, _, _):
        return _load_purchase_snapshot(cur, role, store_id, header_id)


def _normalize_preview_draft(payload, store_id):
    """Validate strict draft fields and exact centavo arithmetic before I/O.

    The input list order defines line numbers and is part of idempotency.
    Never trust a client tenant, status, header/line ID, total or timestamp.
    """
    store_id = _int(store_id)
    _check(type(payload) is dict and set(payload) == {"supplier_id", "eta", "lines"})
    supplier_id = _int(payload["supplier_id"])
    eta = _date(payload["eta"])
    _check(type(payload["lines"]) is list and 1 <= len(payload["lines"]) <= MAX_DRAFT_LINES)
    lines, seen, total = [], set(), 0
    for item in payload["lines"]:
        _check(type(item) is dict and set(item) == {"listing_id", "qty", "cost"})
        listing_id = _int(item["listing_id"])
        _check(listing_id not in seen)
        seen.add(listing_id)
        qty, cost = _int(item["qty"]), _int(item["cost"], 0)
        total = _int(total + _int(qty * cost, 0, MAX_SAFE), 0, MAX_SAFE)
        lines.append({"listing_id": listing_id, "qty": qty, "cost": cost})
    return {"store_id": store_id, "supplier_id": supplier_id, "eta": eta, "lines": lines}


def _draft_ack(snapshot):
    """Allowlisted immutable creation acknowledgement from a verified projection.

    A retry may occur after a later status change; created_state is historical,
    not the current status. Current names and receipt details are not cached.
    """
    _check(snapshot["legacy_po_id"] is None)
    lines = snapshot["lines"]
    _check(1 <= len(lines) <= MAX_DRAFT_LINES and
           snapshot["line_count"] == len(lines))
    _check([line["line_no"] for line in lines] == list(range(1, len(lines) + 1)))
    return {
        **{k: snapshot[k] for k in ("id", "store_id", "supplier_id", "eta", "created",
                                    "legacy_po_id", "line_count", "ordered_cost")},
        "created_state": "Draft",
        "lines": [{k: line[k] for k in ("id", "line_no", "listing_id", "qty", "cost")}
                  for line in lines],
    }


def create_preview_purchase_draft(conn, *, session_digest, user_id, role, store_id,
                                  key, payload):
    """Atomically create a grouped draft only in disposable CI; no runtime route."""
    _check(type(key) is str and bool(key.strip()) and len(key) <= 150)
    normalized = _normalize_preview_draft(payload, store_id)
    with _preview_transaction(conn, session_digest=session_digest, user_id=user_id,
                              role=role, store_id=store_id, write=True) as (cur, adapter, user):
        from app import once, audit, now

        def create():
            # Validate every source before inserting anything. Source changes
            # and application mutations share the existing writer lock.
            supplier_id, eta = normalized["supplier_id"], normalized["eta"]
            _check(cur.execute("""SELECT id FROM agrigrow.suppliers
                WHERE id=%s AND store_id=%s AND active=1""",
                (supplier_id, store_id)).fetchone() is not None)
            for line in normalized["lines"]:
                _check(cur.execute("""SELECT id FROM agrigrow.listings
                    WHERE id=%s AND store_id=%s AND active=1""",
                    (line["listing_id"], store_id)).fetchone() is not None)
            created = now()
            header_id = _int(cur.execute("""INSERT INTO agrigrow.po_headers_v2
                (store_id,supplier_id,eta,created) VALUES(%s,%s,%s,%s)
                RETURNING id""", (store_id, supplier_id, eta, created)).fetchone()["id"])
            for line_no, line in enumerate(normalized["lines"], 1):
                po_id = _int(cur.execute("""INSERT INTO agrigrow.pos
                    (store_id,supplier_id,listing_id,qty,cost,eta,created)
                    VALUES(%s,%s,%s,%s,%s,%s,%s) RETURNING id""",
                    (store_id, supplier_id, line["listing_id"], line["qty"],
                     line["cost"], eta, created)).fetchone()["id"])
                cur.execute("""INSERT INTO agrigrow.po_header_lines_v2
                    (header_id,po_id,store_id,supplier_id,listing_id,line_no)
                    VALUES(%s,%s,%s,%s,%s,%s)""",
                    (header_id, po_id, store_id, supplier_id, line["listing_id"], line_no))
            detail = _load_purchase_snapshot(cur, "manager", store_id, header_id)
            _check(detail["status"] == "Draft")
            ack = _draft_ack(detail)
            audit(adapter, user, store_id, "PO V2 Preview", header_id, "Drafted")
            return ack

        # Existing durable actor/operation/key correlation, but namespace,
        # normalized fingerprint and minimal acknowledgement are v2-specific.
        result = once(adapter, user, DRAFT_OPERATION, key, normalized, create)
        _check(type(result) is dict)
        current = _draft_ack(_load_purchase_snapshot(
            cur, "manager", store_id, _int(result.get("id"))))
        # Reconcile stored acknowledgement against current immutable identity
        # and the requested draft (including every line and its position).
        expected = {k: current[k] for k in ("store_id", "supplier_id", "eta")}
        expected["lines"] = [{k: line[k] for k in ("listing_id", "qty", "cost")}
                             for line in current["lines"]]
        _check(expected == normalized)
        _check(json.dumps(result, sort_keys=True, separators=(",", ":")) ==
               json.dumps(current, sort_keys=True, separators=(",", ":")))
        return current


APPROVAL_OPERATION = "po-v2-approve-preview"


def _approval_ack(snapshot):
    """Minimal historical approval acknowledgement from a verified group.

    A valid current non-draft state may be later than approval. The caller
    must prove durable actor/key correlation before returning this as a replay.
    Legacy projections remain on the existing v1 workflow.
    """
    identity = _draft_ack(snapshot)
    _check(snapshot["status"] in ("Approved", "Partial", "Received"))
    return {
        "id": identity["id"],
        "store_id": identity["store_id"],
        "approved_state": "Approved",
        "line_ids": [line["id"] for line in identity["lines"]],
    }


def approve_preview_purchase_order(conn, *, session_digest, user_id, role, store_id,
                                   key, header_id):
    """Approve a new grouped draft atomically in disposable CI only."""
    _check(type(key) is str and bool(key.strip()) and len(key) <= 150)
    header_id = _int(header_id)
    with _preview_transaction(conn, session_digest=session_digest, user_id=user_id,
                              role=role, store_id=store_id, write=True) as (cur, adapter, user):
        from app import once, audit

        # Verify scope, every membership, source and receipt before correlation.
        # Fingerprint the complete immutable identity, not mutable status or
        # current names. A changed group cannot reuse an earlier approval key.
        snapshot = _load_purchase_snapshot(cur, "manager", store_id, header_id)
        identity = _draft_ack(snapshot)

        def approve_all():
            _check(snapshot["status"] == "Draft")
            for line in identity["lines"]:
                updated = cur.execute("""UPDATE agrigrow.pos SET status='Approved'
                    WHERE id=%s AND store_id=%s AND status='Draft' AND received=0
                    RETURNING id""", (line["id"], store_id)).fetchone()
                _check(updated is not None and updated["id"] == line["id"])
            detail = _load_purchase_snapshot(cur, "manager", store_id, header_id)
            _check(detail["status"] == "Approved" and _draft_ack(detail) == identity)
            ack = _approval_ack(detail)
            audit(adapter, user, store_id, "PO V2 Preview", header_id, "Approved")
            return ack

        result = once(adapter, user, APPROVAL_OPERATION, key, identity, approve_all)
        # Re-read under the same lock and transaction; return only the explicit
        # immutable acknowledgement, never cached cost or current status.
        current = _load_purchase_snapshot(cur, "manager", store_id, header_id)
        _check(_draft_ack(current) == identity)
        ack = _approval_ack(current)
        _check(type(result) is dict and
               json.dumps(result, sort_keys=True, separators=(",", ":")) ==
               json.dumps(ack, sort_keys=True, separators=(",", ":")))
        return ack
