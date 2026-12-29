"""Pure purchasing v2 read projection: synthetic fixtures, no database/runtime API."""

import copy
import json
import sqlite3
import unittest

from purchasing_v2 import ProjectionError, project_purchase_order


MAX_I32 = 2**31 - 1
MAX_SAFE = 2**53 - 1
CREATED = "2026-12-27T00:01:02+00:00"
ETA = "2027-01-01"
RECEIPT_CREATED = "2026-12-27T01:23:45Z"


def movement(receipt, listing_id):
    return {
        "id": 1000 + receipt["id"], "listing_id": listing_id,
        "delta": receipt["accepted"], "kind": "Receipt",
        "source": f"REC-{receipt['id']}", "created": receipt["created"],
    }


def receipt(rid, po_id, accepted, rejected=0):
    return {
        "id": rid, "po_id": po_id, "accepted": accepted, "rejected": rejected,
        "lot": "LOT-1", "expiry": "2027-02-02",
        "reason": "Damaged" if rejected else "", "created": RECEIPT_CREATED,
    }


def snapshot():
    """Distinct header and line IDs; reversed line and receipt order intentionally."""
    header = {
        "id": 88, "store_id": 11, "supplier_id": 12, "eta": ETA,
        "created": CREATED, "legacy_po_id": None,
    }
    supplier = {"id": 12, "store_id": 11, "name": "Synthetic supplier"}
    memberships = [
        {"header_id": 88, "po_id": 43, "store_id": 11, "supplier_id": 12,
         "listing_id": 33, "line_no": 2},
        {"header_id": 88, "po_id": 41, "store_id": 11, "supplier_id": 12,
         "listing_id": 31, "line_no": 1},
    ]
    lines = [
        {"id": 43, "store_id": 11, "supplier_id": 12, "listing_id": 33,
         "qty": 3, "cost": 209, "received": 3, "status": "Received",
         "eta": ETA, "created": CREATED},
        {"id": 41, "store_id": 11, "supplier_id": 12, "listing_id": 31,
         "qty": 10, "cost": 511, "received": 7, "status": "Partial",
         "eta": ETA, "created": CREATED},
    ]
    listings = [
        {"id": 33, "store_id": 11, "sku": "GRAIN", "name": "Grain", "unit": "kg"},
        {"id": 31, "store_id": 11, "sku": "SEED", "name": "Seed", "unit": "bag"},
    ]
    receipts = [receipt(21, 41, 5), receipt(23, 43, 3), receipt(22, 41, 2, 1)]
    movements = [movement(r, {41: 31, 43: 33}[r["po_id"]]) for r in receipts]
    return {
        "role": "manager", "store_id": 11, "header_id": 88, "header": header,
        "supplier": supplier, "memberships": memberships, "lines": lines,
        "listings": listings, "receipts": receipts, "movements": movements,
    }


def blank_states(s, states):
    """Set (status, received) per line; caller supplies any real history."""
    s["receipts"], s["movements"] = [], []
    for line, (state, received) in zip(s["lines"], states):
        line.update(status=state, received=received)


def append_receipt(s, r):
    s["receipts"].append(r)
    if r["accepted"]:
        listing_id = next(l["listing_id"] for l in s["lines"] if l["id"] == r["po_id"])
        s["movements"].append(movement(r, listing_id))


def first_line(s):
    return next(line for line in s["lines"] if line["id"] == 41)


def second_line(s):
    return next(line for line in s["lines"] if line["id"] == 43)


class PurchasingV2Projection(unittest.TestCase):
    def assert_invalid(self, s):
        with self.assertRaises(ProjectionError) as error:
            project_purchase_order(**s)
        self.assertIsInstance(error.exception, ValueError)

    def test_manager_projection_has_exact_fields_order_and_totals(self):
        s = snapshot()
        d = project_purchase_order(**s)
        self.assertEqual(set(d), {
            "id", "store_id", "supplier_id", "supplier", "eta", "created",
            "legacy_po_id", "status", "line_count", "completed_line_count",
            "lines", "ordered_cost",
        })
        self.assertEqual(d["id"], 88)
        self.assertEqual(d["store_id"], 11)
        self.assertEqual(d["supplier_id"], 12)
        self.assertEqual(d["supplier"], "Synthetic supplier")
        self.assertEqual(d["eta"], ETA)
        self.assertEqual(d["created"], CREATED)
        self.assertIsNone(d["legacy_po_id"])
        self.assertEqual(d["status"], "Partial")
        self.assertEqual(d["line_count"], 2)
        self.assertEqual(d["completed_line_count"], 1)
        self.assertEqual(d["ordered_cost"], 10 * 511 + 3 * 209)
        self.assertEqual([x["id"] for x in d["lines"]], [41, 43])
        self.assertEqual([x["line_no"] for x in d["lines"]], [1, 2])
        first, second = d["lines"]
        self.assertEqual(set(first), {
            "id", "line_no", "listing_id", "sku", "product", "unit", "qty",
            "received", "outstanding", "status", "rejected_total",
            "receipt_history", "history_reconciled", "cost", "ordered_cost",
        })
        self.assertEqual((first["listing_id"], first["sku"], first["product"], first["unit"]),
                         (31, "SEED", "Seed", "bag"))
        self.assertEqual((first["qty"], first["received"], first["outstanding"],
                          first["rejected_total"], first["status"]), (10, 7, 3, 1, "Partial"))
        self.assertEqual((first["cost"], first["ordered_cost"]), (511, 5110))
        self.assertEqual((second["qty"], second["received"], second["outstanding"],
                          second["status"], second["unit"]), (3, 3, 0, "Received", "kg"))
        self.assertIs(first["history_reconciled"], True)
        self.assertIs(second["history_reconciled"], True)
        self.assertEqual([x["id"] for x in first["receipt_history"]], [22, 21])
        r = first["receipt_history"][0]
        self.assertEqual(r, {
            "id": 22, "accepted": 2, "rejected": 1, "lot": "LOT-1",
            "expiry": "2027-02-02", "reason": "Damaged",
            "created": RECEIPT_CREATED, "movement_id": 1022,
        })

    def test_staff_projection_omits_cost_recursively_and_ignores_extras(self):
        s = snapshot()
        s["role"] = "staff"
        s["header"]["internal_note"] = "NEVER_RETURN_ME"
        s["supplier"]["contact"] = "NEVER_RETURN_ME"
        for row in [*s["memberships"], *s["lines"], *s["listings"],
                    *s["receipts"], *s["movements"]]:
            row["unexpected"] = {"cost": "NEVER_RETURN_ME"}
        for line in s["lines"]:
            line.pop("cost")
        d = project_purchase_order(**s)
        dumped = json.dumps(d)
        self.assertNotIn('cost', dumped.lower())
        self.assertNotIn("NEVER_RETURN_ME", dumped)
        self.assertEqual(d["line_count"], 2)
        self.assertEqual(d["lines"][0]["outstanding"], 3)
        s["lines"][0]["cost"] = 123456789
        s["lines"][1]["cost"] = 987654321
        self.assertEqual(project_purchase_order(**s), d)

    def test_input_snapshot_not_mutated_and_result_does_not_alias(self):
        s = snapshot()
        before = copy.deepcopy(s)
        d = project_purchase_order(**s)
        self.assertEqual(s, before)
        self.assertEqual(d, project_purchase_order(**s))
        d["lines"][0]["receipt_history"][0]["reason"] = "edited output"
        d["lines"].clear()
        self.assertEqual(s, before)

    def test_pure_projection_lifecycle_draft_and_approved(self):
        for state in ("Draft", "Approved"):
            with self.subTest(state=state):
                s = snapshot()
                blank_states(s, [(state, 0), (state, 0)])
                d = project_purchase_order(**s)
                self.assertEqual(d["status"], state)
                self.assertEqual(d["completed_line_count"], 0)
                self.assertTrue(all(l["outstanding"] == l["qty"] for l in d["lines"]))
                self.assertTrue(all(l["receipt_history"] == [] for l in d["lines"]))

    def test_lifecycle_received_all_lines(self):
        s = snapshot()
        first_line(s).update(status="Received", received=10)
        append_receipt(s, receipt(24, 41, 3))
        d = project_purchase_order(**s)
        self.assertEqual(d["status"], "Received")
        self.assertEqual(d["completed_line_count"], 2)
        self.assertTrue(all(line["outstanding"] == 0 for line in d["lines"]))

    def test_lifecycle_received_mixed_with_approved_is_partial(self):
        s = snapshot()
        blank_states(s, [("Received", 3), ("Approved", 0)])
        append_receipt(s, receipt(23, 43, 3))
        d = project_purchase_order(**s)
        self.assertEqual(d["status"], "Partial")
        self.assertEqual(d["completed_line_count"], 1)
        self.assertEqual(d["lines"][0]["status"], "Approved")

    def test_rejection_only_receipts_and_attempt_totals_do_not_reduce_outstanding(self):
        s = snapshot()
        blank_states(s, [("Approved", 0), ("Partial", 0)])
        # Each attempt is bounded by outstanding, but repeated rejects can exceed ordered.
        append_receipt(s, receipt(21, 41, 0, 9))
        append_receipt(s, receipt(22, 41, 0, 10))
        d = project_purchase_order(**s)
        self.assertEqual(d["status"], "Partial")
        self.assertEqual(d["completed_line_count"], 0)
        l = d["lines"][0]
        self.assertEqual((l["received"], l["rejected_total"], l["outstanding"]), (0, 19, 10))
        self.assertTrue(all(r["movement_id"] is None for r in l["receipt_history"]))
        first_line(s).update(status="Received", received=10)
        append_receipt(s, receipt(23, 41, 10))
        d = project_purchase_order(**s)
        self.assertEqual(d["lines"][0]["rejected_total"], 19)
        self.assertEqual(d["lines"][0]["outstanding"], 0)

    def test_legacy_provenance_keeps_exact_existing_po_id(self):
        s = snapshot()
        s["header"]["legacy_po_id"] = 41
        for key, field, target in (
            ("memberships", "po_id", 41), ("lines", "id", 41),
            ("listings", "id", 31), ("receipts", "po_id", 41),
            ("movements", "listing_id", 31),
        ):
            s[key] = [row for row in s[key] if row[field] == target]
        d = project_purchase_order(**s)
        self.assertEqual((d["id"], d["legacy_po_id"], d["lines"][0]["id"]), (88, 41, 41))
        self.assertEqual(d["line_count"], 1)
        for invalid in (43, True, 0, -1, "41", MAX_I32 + 1):
            with self.subTest(provenance=invalid):
                bad = copy.deepcopy(s)
                bad["header"]["legacy_po_id"] = invalid
                self.assert_invalid(bad)
        s["memberships"][0]["line_no"] = 2
        self.assert_invalid(s)
        s = snapshot()
        s["header"]["legacy_po_id"] = 41
        self.assert_invalid(s)

    def test_scope_mismatch_and_denied_roles(self):
        for role in ("farmer", "admin", "platform-admin", "", None, True, "Manager"):
            with self.subTest(role=role):
                s = snapshot()
                s["role"] = role
                self.assert_invalid(s)
        for scope, value in (("store_id", 13), ("header_id", 89),
                             ("header_id", 41), ("store_id", True), ("header_id", 88.0)):
            with self.subTest(scope=scope, value=value):
                s = snapshot()
                s[scope] = value
                self.assert_invalid(s)

    def test_relationship_integrity(self):
        mutations = [
            ("header", None, "store_id", 13), ("header", None, "supplier_id", 13),
            ("supplier", None, "store_id", 13), ("supplier", None, "id", 13),
            ("memberships", 0, "header_id", 89), ("memberships", 0, "store_id", 13),
            ("memberships", 0, "supplier_id", 13), ("memberships", 0, "po_id", 44),
            ("memberships", 0, "listing_id", 34), ("lines", 0, "store_id", 13),
            ("lines", 0, "supplier_id", 13), ("lines", 0, "listing_id", 34),
            ("lines", 0, "id", 44), ("listings", 0, "store_id", 13),
            ("listings", 0, "id", 34), ("receipts", 0, "po_id", 44),
            ("movements", 0, "listing_id", 33),
            ("lines", 0, "eta", "2027-01-02"), ("lines", 0, "created", RECEIPT_CREATED),
        ]
        for key, idx, field, value in mutations:
            with self.subTest(key=key, field=field):
                s = snapshot()
                (s[key] if idx is None else s[key][idx])[field] = value
                self.assert_invalid(s)

    def test_collection_duplicates_missing_and_extraneous_records(self):
        for key in ("memberships", "lines", "listings", "receipts", "movements"):
            with self.subTest(key=key, case="duplicate"):
                s = snapshot()
                s[key].append(copy.deepcopy(s[key][0]))
                self.assert_invalid(s)
            with self.subTest(key=key, case="missing"):
                s = snapshot()
                s[key].pop(0)
                self.assert_invalid(s)
            with self.subTest(key=key, case="extra"):
                s = snapshot()
                row = copy.deepcopy(s[key][0])
                # Distinct record identity, but an unrelated row in a complete snapshot.
                if key == "memberships":
                    row.update(po_id=91, listing_id=91, line_no=9)
                else:
                    row["id"] = 91
                    if key == "receipts":
                        row["po_id"] = 91
                    if key == "movements":
                        row["source"] = "REC-91"
                s[key].append(row)
                self.assert_invalid(s)
            with self.subTest(key=key, case="empty"):
                s = snapshot()
                s[key] = []
                self.assert_invalid(s)
        s = snapshot()
        s["memberships"][0]["line_no"] = s["memberships"][1]["line_no"]
        self.assert_invalid(s)
        s = snapshot()
        s["memberships"][0]["listing_id"] = 31
        s["lines"][0]["listing_id"] = 31
        s["listings"].pop(0)
        self.assert_invalid(s)

    def test_missing_required_fields_are_not_inferred(self):
        for key, fields in {
            "header": ("id", "store_id", "supplier_id", "eta", "created", "legacy_po_id"),
            "supplier": ("id", "store_id", "name"),
            "memberships": ("header_id", "po_id", "store_id", "supplier_id", "listing_id", "line_no"),
            "lines": ("id", "store_id", "supplier_id", "listing_id", "qty", "cost",
                      "received", "status", "eta", "created"),
            "listings": ("id", "store_id", "sku", "name", "unit"),
            "receipts": ("id", "po_id", "accepted", "rejected", "lot", "expiry", "reason", "created"),
            "movements": ("id", "listing_id", "delta", "kind", "source", "created"),
        }.items():
            for field in fields:
                with self.subTest(key=key, field=field):
                    s = snapshot()
                    row = s[key] if isinstance(s[key], dict) else s[key][0]
                    del row[field]
                    self.assert_invalid(s)

    def test_malformed_collections_and_rows(self):
        for key in ("header", "supplier", "memberships", "lines", "listings", "receipts", "movements"):
            for value in (None, "wrong", False, 1):
                with self.subTest(key=key, value=value):
                    s = snapshot()
                    s[key] = value
                    self.assert_invalid(s)
            if key not in ("header", "supplier"):
                with self.subTest(key=key, value="non-mapping row"):
                    s = snapshot()
                    s[key][0] = "bad row"
                    self.assert_invalid(s)

    def test_ids_and_quantities_reject_noninteger_and_out_of_range(self):
        cases = [
            ("header", "id"), ("header", "store_id"), ("supplier", "id"),
            ("memberships", "line_no"), ("memberships", "po_id"),
            ("lines", "qty"), ("lines", "id"), ("listings", "id"),
            ("receipts", "id"), ("movements", "id"),
        ]
        for key, field in cases:
            for value in (True, False, 1.0, "1", 0, -1, MAX_I32 + 1, None):
                with self.subTest(key=key, field=field, value=value):
                    s = snapshot()
                    row = s[key] if isinstance(s[key], dict) else s[key][0]
                    row[field] = value
                    self.assert_invalid(s)
        for key, field in (("lines", "cost"), ("lines", "received"),
                           ("receipts", "accepted"), ("receipts", "rejected"),
                           ("movements", "delta")):
            for value in (True, False, 2.0, "2", -1, MAX_I32 + 1, None):
                with self.subTest(key=key, field=field, value=value):
                    s = snapshot()
                    s[key][0][field] = value
                    self.assert_invalid(s)

    def test_dates_and_timestamps_are_canonical_and_real(self):
        for key, field, values in (
            ("header", "eta", ("", "2027-1-01", "2027-02-30", "2027-01-01T00:00:00Z", None)),
            ("header", "created", ("", "2027-01-01", "2027-01-01T00:00:00",
                                   "2027-01-01T00:00:00+08:00", "2027-02-30T00:00:00Z", None)),
            ("receipts", "created", ("2026-12-27T25:00:00Z", "not-a-time", None)),
            ("receipts", "expiry", ("2027-2-02", "2027-02-30", 20270202, None)),
            ("movements", "created", ("2026-12-27T00:00:00", "2026-12-27T01:00:00+08:00", None)),
        ):
            for value in values:
                with self.subTest(key=key, field=field, value=value):
                    s = snapshot()
                    row = s[key] if isinstance(s[key], dict) else s[key][0]
                    row[field] = value
                    if key == "header":
                        for line in s["lines"]:
                            line[field] = value
                    self.assert_invalid(s)

    def test_text_fields_reject_malformed_or_missing_required_content(self):
        for key, field in (("supplier", "name"), ("listings", "sku"),
                           ("listings", "name"), ("listings", "unit")):
            for value in ("", "  ", None, 123, "X" * 501):
                with self.subTest(key=key, field=field, value=str(value)[:15]):
                    s = snapshot()
                    row = s[key] if isinstance(s[key], dict) else s[key][0]
                    row[field] = value
                    self.assert_invalid(s)
        for field in ("lot", "expiry", "reason"):
            s = snapshot()
            s["receipts"][0][field] = 3
            self.assert_invalid(s)
        for field in ("lot", "reason"):
            s = snapshot()
            s["receipts"][0][field] = "X" * 501
            self.assert_invalid(s)
        for value in ("", "   "):
            s = snapshot()
            next(r for r in s["receipts"] if r["rejected"])["reason"] = value
            self.assert_invalid(s)

    def test_invalid_status_and_inconsistent_lifecycle(self):
        # All fixture rows otherwise reconcile; state corruption must still fail.
        for status in ("Draft", "Approved", "Received", "Cancelled", "partial", None):
            with self.subTest(status=status):
                s = snapshot()
                first_line(s)["status"] = status
                self.assert_invalid(s)
        for status in ("Draft", "Approved", "Partial"):
            with self.subTest(full_line_status=status):
                s = snapshot()
                second_line(s)["status"] = status
                self.assert_invalid(s)
        s = snapshot()
        blank_states(s, [("Approved", 0), ("Draft", 0)])
        self.assert_invalid(s)
        s = snapshot()
        blank_states(s, [("Approved", 0), ("Partial", 0)])
        self.assert_invalid(s)
        s = snapshot()
        first_line(s)["received"] = first_line(s)["qty"] + 1
        self.assert_invalid(s)

    def test_history_and_outstanding_enforced_in_receipt_id_order(self):
        s = snapshot()
        first_line(s)["received"] = 8
        self.assert_invalid(s)
        s = snapshot()
        # Accepted sum remains 7, but in receipt ID order second attempt exceeds outstanding.
        next(r for r in s["receipts"] if r["id"] == 22)["rejected"] = 4
        self.assert_invalid(s)
        s = snapshot()
        blank_states(s, [("Approved", 0), ("Partial", 0)])
        append_receipt(s, receipt(21, 41, 0))
        self.assert_invalid(s)
        s = snapshot()
        # Sorting by ID matters: rejected-only after completion is not valid.
        first_line(s).update(status="Received", received=10)
        append_receipt(s, receipt(24, 41, 3))
        append_receipt(s, receipt(25, 41, 0, 1))
        self.assert_invalid(s)

    def test_ledger_exact_one_accepted_receipt_matching_and_reject_only_none(self):
        o = snapshot()
        for field, value in (("source", "REC-999"), ("source", "REC-021"),
                             ("kind", "Adjustment"), ("delta", 4), ("delta", 0),
                             ("listing_id", 33)):
            with self.subTest(field=field, value=value):
                s = copy.deepcopy(o)
                s["movements"][0][field] = value
                self.assert_invalid(s)
        s = snapshot()
        duplicate = copy.deepcopy(s["movements"][0])
        duplicate["id"] += 100
        s["movements"].append(duplicate)
        self.assert_invalid(s)
        s = snapshot()
        blank_states(s, [("Approved", 0), ("Partial", 0)])
        r = receipt(21, 41, 0, 2)
        s["receipts"].append(r)
        # No movement is permitted for rejected-only attempts, not even a zero delta.
        s["movements"].append(movement(r, 31))
        self.assert_invalid(s)

    def test_cost_is_exact_nonnegative_and_safe_for_javascript(self):
        s = snapshot()
        blank_states(s, [("Draft", 0), ("Draft", 0)])
        for l in s["lines"]:
            l["cost"] = 0
            l["qty"] = MAX_I32
        self.assertEqual(project_purchase_order(**s)["ordered_cost"], 0)
        first_line(s).update(qty=2**22, cost=MAX_I32)
        # Both operands within the cap. Product below MAX_SAFE and exact.
        d = project_purchase_order(**s)
        self.assertLess(d["ordered_cost"], MAX_SAFE)
        self.assertEqual(d["ordered_cost"], 2**22 * MAX_I32)
        first_line(s).update(qty=2**22 + 1, cost=MAX_I32)
        self.assert_invalid(s)  # individual ordered cost cannot be represented safely
        first_line(s).update(qty=2**22, cost=MAX_I32)
        second_line(s).update(qty=2**22, cost=MAX_I32)
        self.assert_invalid(s)  # individually safe, total unsafe

    def test_errors_do_not_echo_sensitive_raw_values(self):
        s = snapshot()
        marker = "SENSITIVE_SOURCE_VALUE_NOT_FOR_ERROR"
        s["lines"][0]["cost"] = marker
        with self.assertRaises(ProjectionError) as error:
            project_purchase_order(**s)
        self.assertNotIn(marker, str(error.exception))
        s = snapshot()
        s["receipts"][0]["reason"] = {"private": marker}
        with self.assertRaises(ProjectionError) as error:
            project_purchase_order(**s)
        self.assertNotIn(marker, str(error.exception))



class PurchasingV2SnapshotQueries(unittest.TestCase):
    """Run the internal SELECTs over relational fixtures; not a PostgreSQL/auth test.

    SQLite's attached in-memory schema and parameter adapter exercise the shared
    SQL subset against actual rows. PostgreSQL transaction/auth guards remain
    the separate disposable PostgreSQL integration test's responsibility.
    """

    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.db.row_factory = sqlite3.Row
        self.db.execute("ATTACH DATABASE ':memory:' AS agrigrow")
        self.db.executescript("""
            CREATE TABLE agrigrow.po_headers_v2 (id INTEGER, store_id INTEGER,
                supplier_id INTEGER, eta TEXT, created TEXT, legacy_po_id INTEGER);
            CREATE TABLE agrigrow.suppliers (id INTEGER, store_id INTEGER, name TEXT);
            CREATE TABLE agrigrow.po_header_lines_v2 (header_id INTEGER, po_id INTEGER,
                store_id INTEGER, supplier_id INTEGER, listing_id INTEGER, line_no INTEGER);
            CREATE TABLE agrigrow.pos (id INTEGER, store_id INTEGER, supplier_id INTEGER,
                listing_id INTEGER, qty INTEGER, cost INTEGER, received INTEGER,
                status TEXT, eta TEXT, created TEXT);
            CREATE TABLE agrigrow.listings (id INTEGER, store_id INTEGER,
                sku TEXT, name TEXT, unit TEXT);
            CREATE TABLE agrigrow.receipts (id INTEGER, po_id INTEGER, accepted INTEGER,
                rejected INTEGER, lot TEXT, expiry TEXT, reason TEXT, created TEXT);
            CREATE TABLE agrigrow.movements (id INTEGER, listing_id INTEGER, delta INTEGER,
                kind TEXT, source TEXT, created TEXT);
        """)
        self.source = snapshot()
        fixtures = {
            "po_headers_v2": [self.source["header"]],
            "suppliers": [self.source["supplier"]],
            "po_header_lines_v2": self.source["memberships"],
            "pos": self.source["lines"],
            "listings": self.source["listings"],
            "receipts": self.source["receipts"],
            "movements": self.source["movements"],
        }
        for table, records in fixtures.items():
            for item in records:
                self.add_record(table, item)
        self.db.commit()
        self.statements = []

        class DictCursorResult:
            def __init__(self, cursor):
                self.cursor = cursor

            def fetchone(self):
                row = self.cursor.fetchone()
                return dict(row) if row is not None else None

            def fetchall(self):
                return [dict(row) for row in self.cursor.fetchall()]

        class PreviewCursor:
            def execute(_, sql, params=()):
                self.statements.append(sql)
                return DictCursorResult(self.db.execute(sql.replace("%s", "?"), params))

        self.cursor = PreviewCursor()

    def add_record(self, table, row):
        self.db.execute(
            f"INSERT INTO agrigrow.{table} ({','.join(row)}) "
            f"VALUES ({','.join('?' for _ in row)})", tuple(row.values()))

    def load(self, role="manager", store_id=11, header_id=88):
        from purchasing_v2 import _load_purchase_snapshot
        return _load_purchase_snapshot(self.cursor, role=role, store_id=store_id,
                                       header_id=header_id)

    def test_manager_staff_parity_and_staff_query_excludes_cost(self):
        before = self.db.total_changes
        manager = self.load()
        self.assertEqual(manager, project_purchase_order(**self.source))
        self.statements.clear()
        staff = self.load(role="staff")
        self.assertEqual(staff, project_purchase_order(**{**self.source, "role": "staff"}))
        self.assertTrue(self.statements)
        self.assertFalse(any("cost" in q.lower() or "select *" in q.lower()
                             or "p.*" in q.lower() for q in self.statements))
        self.assertNotIn("ordered_cost", staff)
        self.assertTrue(all("cost" not in l and "ordered_cost" not in l for l in staff["lines"]))
        self.assertEqual(self.db.total_changes, before)

    def test_scope_missing_and_empty_header_fail_without_fallback(self):
        for store_id, header_id in ((12, 88), (11, 999)):
            with self.subTest(store_id=store_id, header_id=header_id):
                with self.assertRaises(ProjectionError) as error:
                    self.load(store_id=store_id, header_id=header_id)
                self.assertEqual(str(error.exception),
                                 "Purchase order snapshot unavailable or inconsistent")
        self.add_record("po_headers_v2", {**self.source["header"], "id": 89})
        with self.assertRaises(ProjectionError):
            self.load(header_id=89)

    def test_receipt_source_collision_and_wrong_listing_are_not_filtered_out(self):
        ref = self.source["movements"][0]
        # Same receipt reference on wrong listing, wrong kind and extra row.
        self.add_record("movements", {**ref, "id": 9999,
                                      "listing_id": 9999, "kind": "Adjustment"})
        with self.assertRaises(ProjectionError):
            self.load()
        self.db.execute("DELETE FROM agrigrow.movements WHERE id=9999")
        self.db.execute("UPDATE agrigrow.movements SET listing_id=9999 WHERE id=?",
                        (ref["id"],))
        with self.assertRaises(ProjectionError):
            self.load()

    def test_reject_only_receipt_presence_and_unrelated_receipt_source(self):
        self.add_record("receipts", receipt(24, 41, 0, 1))
        self.add_record("movements", {**movement(receipt(99, 0, 1), 9999)})
        projected = self.load()
        line = next(l for l in projected["lines"] if l["id"] == 41)
        self.assertEqual(line["receipt_history"][0]["id"], 24)
        self.assertIsNone(line["receipt_history"][0]["movement_id"])
        self.add_record("movements", movement(receipt(24, 41, 0, 1), 9999))
        with self.assertRaises(ProjectionError):
            self.load()

    def test_missing_line_and_mixed_draft_do_not_project(self):
        self.db.execute("DELETE FROM agrigrow.pos WHERE id=41")
        with self.assertRaises(ProjectionError):
            self.load()
        line = next(l for l in self.source["lines"] if l["id"] == 41)
        self.add_record("pos", {**line, "received": 0, "status": "Draft"})
        self.db.execute("DELETE FROM agrigrow.receipts WHERE po_id=41")
        with self.assertRaises(ProjectionError):
            self.load()


class PreviewLoaderGuard(unittest.TestCase):
    def test_environment_and_identity_guard_before_connection_or_driver(self):
        import os
        from unittest.mock import patch
        from purchasing_v2 import load_preview_purchase_order
        valid = dict(session_digest="a" * 64, user_id=1, role="manager",
                     store_id=11, header_id=88)
        for environment in ({}, {"AGRIGROW_ENV": "production"},
                            {"AGRIGROW_ENV": "development"},
                            {"AGRIGROW_ENV": "ci", "VERCEL": "1"}):
            with self.subTest(environment=environment), patch.dict(os.environ, environment, clear=True):
                with self.assertRaises(ProjectionError):
                    load_preview_purchase_order(None, **valid)
        with patch.dict(os.environ, {"AGRIGROW_ENV": "ci"}, clear=True):
            for change in ({"session_digest": "not-a-digest"}, {"role": "admin"},
                           {"role": "farmer"}, {"store_id": False}, {"user_id": 0},
                           {"header_id": 2**31}):
                with self.subTest(change=change), self.assertRaises(ProjectionError):
                    load_preview_purchase_order(None, **{**valid, **change})


def draft_payload():
    return {
        "supplier_id": 12, "eta": ETA,
        "lines": [{"listing_id": 33, "qty": 3, "cost": 209},
                  {"listing_id": 31, "qty": 10, "cost": 511}],
    }


class PreviewDraftContract(unittest.TestCase):
    def normalize(self, payload, store_id=11):
        from purchasing_v2 import _normalize_preview_draft
        return _normalize_preview_draft(payload, store_id)

    def test_normalization_preserves_line_order_and_copies_payload(self):
        original = draft_payload()
        before = copy.deepcopy(original)
        output = self.normalize(original)
        self.assertEqual(output, {"store_id": 11, **before})
        self.assertEqual(original, before)
        self.assertIsNot(output["lines"], original["lines"])
        self.assertIsNot(output["lines"][0], original["lines"][0])
        output["lines"][0]["qty"] = 1
        self.assertEqual(original, before)
        other = copy.deepcopy(before)
        other["lines"].reverse()
        self.assertEqual(self.normalize(other)["lines"], other["lines"])
        self.assertNotEqual(self.normalize(other), self.normalize(before))

    def test_payload_shape_and_scope_must_be_exact(self):
        base = draft_payload()
        for candidate in (None, [], {}, {**base, "store_id": 11},
                          {**base, "ignored": True}, {**base, "lines": []},
                          {**base, "lines": None},
                          {**base, "lines": [None]},
                          {**base, "lines": [{**base["lines"][0], "status": "Approved"}]},
                          {"supplier_id": 12, "lines": base["lines"]},
                          {**base, "lines": [{"listing_id": 33, "qty": 3}]},
                          {**base, "lines": [base["lines"][0], base["lines"][0]]}):
            with self.subTest(candidate=candidate), self.assertRaises(ProjectionError):
                self.normalize(candidate)
        for invalid_store in (0, -1, True, "11", MAX_I32+1):
            with self.subTest(store=invalid_store), self.assertRaises(ProjectionError):
                self.normalize(base, invalid_store)

    def test_integer_and_canonical_calendar_date_bounds(self):
        base = draft_payload()
        for field in ("supplier_id", "listing_id", "qty", "cost"):
            values = [False, True, -1, 1.0, "1", None, MAX_I32+1]
            if field != "cost":
                values.append(0)
            for value in values:
                candidate = copy.deepcopy(base)
                if field == "supplier_id":
                    candidate[field] = value
                else:
                    candidate["lines"][0][field] = value
                with self.subTest(field=field, value=value), self.assertRaises(ProjectionError):
                    self.normalize(candidate)
        for bad_date in ("2027-2-01", "2027-02-29", "2027-01-01 ", "", None,
                         "2027-01-01T00:00:00Z"):
            with self.subTest(eta=bad_date), self.assertRaises(ProjectionError):
                self.normalize({**base, "eta": bad_date})
        self.assertEqual(self.normalize({**base, "eta": "2028-02-29"})["eta"], "2028-02-29")
        self.assertEqual(self.normalize({**base, "lines": [{"listing_id": MAX_I32,
                     "qty": MAX_I32, "cost": 0}]})["lines"][0]["cost"], 0)

    def test_line_count_and_exact_aggregate_cost_bounds(self):
        base = draft_payload()
        def lines(n):
            return [{"listing_id": i+1, "qty": 1, "cost": 0} for i in range(n)]
        self.assertEqual(len(self.normalize({**base, "lines": lines(1)})["lines"]), 1)
        self.assertEqual(len(self.normalize({**base, "lines": lines(50)})["lines"]), 50)
        with self.assertRaises(ProjectionError):
            self.normalize({**base, "lines": lines(51)})
        # Each line fits individually; the combined centavo total does not.
        excessive = [{"listing_id": i+1, "qty": MAX_I32, "cost": 3_000_000}
                     for i in range(2)]
        self.assertLess(excessive[0]["qty"]*excessive[0]["cost"], MAX_SAFE)
        self.assertGreater(sum(x["qty"]*x["cost"] for x in excessive), MAX_SAFE)
        for over in (excessive, [{"listing_id": 1, "qty": MAX_I32, "cost": MAX_I32}]):
            with self.assertRaises(ProjectionError):
                self.normalize({**base, "lines": over})

    def test_creation_ack_is_allowlisted_and_independent_of_mutable_state(self):
        from purchasing_v2 import _draft_ack
        raw = snapshot()
        draft = copy.deepcopy(raw)
        blank_states(draft, [("Draft", 0), ("Draft", 0)])
        ack = _draft_ack(project_purchase_order(**draft))
        expected = {"id": 88, "store_id": 11, "supplier_id": 12, "eta": ETA,
                    "created": CREATED, "legacy_po_id": None, "created_state": "Draft",
                    "line_count": 2, "ordered_cost": 10*511+3*209,
                    "lines": [{"id": 41, "line_no": 1, "listing_id": 31,
                               "qty": 10, "cost": 511},
                              {"id": 43, "line_no": 2, "listing_id": 33,
                               "qty": 3, "cost": 209}]}
        self.assertEqual(ack, expected)
        # Live detail might now be partial and supplier/listing labels renamed;
        # replay acknowledgement still represents the original creation event.
        raw["supplier"]["name"] = "Renamed supplier"
        raw["listings"][0]["name"] = "Renamed item"
        self.assertEqual(_draft_ack(project_purchase_order(**raw)), expected)

    def test_creation_environment_identity_and_payload_guard_before_driver(self):
        import os
        from unittest.mock import patch
        from purchasing_v2 import create_preview_purchase_draft
        valid = dict(session_digest="a"*64, user_id=1, role="manager", store_id=11,
                     key="synthetic-preview-key", payload=draft_payload())
        for env in ({}, {"AGRIGROW_ENV": "production"}, {"AGRIGROW_ENV": "development"},
                    {"AGRIGROW_ENV": "ci", "VERCEL": "1"}):
            with self.subTest(env=env), patch.dict(os.environ, env, clear=True):
                with self.assertRaises(ProjectionError):
                    create_preview_purchase_draft(None, **valid)
        with patch.dict(os.environ, {"AGRIGROW_ENV": "ci"}, clear=True):
            for change in ({"session_digest": "not-a-digest"}, {"role": "staff"},
                           {"role": "admin"}, {"role": "farmer"}, {"store_id": False},
                           {"user_id": 0}, {"key": ""}, {"key": " "},
                           {"key": "z"*151}, {"key": 1}, {"payload": {}},
                           {"payload": {"supplier_id": True, "eta": ETA, "lines": []}}):
                with self.subTest(change=change), self.assertRaises(ProjectionError):
                    create_preview_purchase_draft(None, **{**valid, **change})


class PreviewApprovalContract(unittest.TestCase):
    def test_approval_ack_is_ordered_minimal_and_independent_of_receipt_progress(self):
        from purchasing_v2 import _approval_ack
        raw = snapshot()
        approved = copy.deepcopy(raw)
        blank_states(approved, [("Approved", 0), ("Approved", 0)])
        expected = {
            "id": 88, "store_id": 11, "approved_state": "Approved",
            "line_ids": [41, 43],
        }
        fresh = project_purchase_order(**approved)
        before = copy.deepcopy(fresh)
        ack = _approval_ack(fresh)
        self.assertEqual(ack, expected)
        self.assertEqual(fresh, before)
        ack["line_ids"].clear()
        self.assertEqual(_approval_ack(fresh), expected)
        self.assertEqual(fresh, before)
        # Replaying an accepted approval after real receipts are recorded must
        # return historical acknowledgement, not a stale current-status claim.
        raw["supplier"]["name"] = "Renamed supplier"
        raw["listings"][0]["name"] = "Renamed item"
        self.assertEqual(project_purchase_order(**raw)["status"], "Partial")
        self.assertEqual(_approval_ack(project_purchase_order(**raw)), expected)
        first_line(raw).update(status="Received", received=10)
        append_receipt(raw, receipt(24, 41, 3))
        self.assertEqual(project_purchase_order(**raw)["status"], "Received")
        self.assertEqual(_approval_ack(project_purchase_order(**raw)), expected)

    def test_approval_ack_rejects_draft_and_legacy_header(self):
        from purchasing_v2 import _approval_ack
        raw = snapshot()
        blank_states(raw, [("Draft", 0), ("Draft", 0)])
        with self.assertRaises(ProjectionError):
            _approval_ack(project_purchase_order(**raw))
        # Even a valid backfilled single-line header is read-only in the
        # preview; v2 must not transition pre-existing v1 purchases.
        blank_states(raw, [("Approved", 0), ("Approved", 0)])
        raw["header"]["legacy_po_id"] = 41
        for key, field, target in (
            ("memberships", "po_id", 41), ("lines", "id", 41),
            ("listings", "id", 31),
        ):
            raw[key] = [row for row in raw[key] if row[field] == target]
        with self.assertRaises(ProjectionError):
            _approval_ack(project_purchase_order(**raw))

    def test_approval_ack_rejects_invalid_line_count_and_order(self):
        from purchasing_v2 import _approval_ack
        raw = snapshot()
        blank_states(raw, [("Approved", 0), ("Approved", 0)])
        good = project_purchase_order(**raw)
        for candidate in (
            {**good, "line_count": 3},
            {**good, "line_count": 0, "lines": []},
            {**good, "lines": list(reversed(good["lines"]))},
            {**good, "lines": [{**good["lines"][0], "line_no": 2}, good["lines"][1]]},
            {**good, "lines": [good["lines"][0], {**good["lines"][1], "line_no": 3}]},
        ):
            with self.subTest(candidate=candidate), self.assertRaises(ProjectionError):
                _approval_ack(candidate)

    def test_approval_environment_identity_and_request_guard_before_driver(self):
        import os
        from unittest.mock import patch
        from purchasing_v2 import approve_preview_purchase_order
        valid = dict(session_digest="a"*64, user_id=1, role="manager",
                     store_id=11, key="synthetic-approval-key", header_id=88)
        for env in ({}, {"AGRIGROW_ENV": "production"}, {"AGRIGROW_ENV": "development"},
                    {"AGRIGROW_ENV": "ci", "VERCEL": "1"}):
            with self.subTest(env=env), patch.dict(os.environ, env, clear=True):
                with self.assertRaises(ProjectionError):
                    approve_preview_purchase_order(None, **valid)
        with patch.dict(os.environ, {"AGRIGROW_ENV": "ci"}, clear=True):
            for change in ({"session_digest": "not-a-digest"}, {"role": "staff"},
                           {"role": "admin"}, {"role": "farmer"}, {"store_id": False},
                           {"user_id": 0}, {"header_id": False}, {"header_id": 0},
                           {"header_id": MAX_I32+1}, {"header_id": 88.0},
                           {"header_id": "88"}, {"key": ""}, {"key": "  "},
                           {"key": "z"*151}, {"key": 1}):
                with self.subTest(change=change), self.assertRaises(ProjectionError):
                    approve_preview_purchase_order(None, **{**valid, **change})


if __name__ == "__main__":
    unittest.main()
