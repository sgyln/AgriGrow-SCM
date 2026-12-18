# Implementation status — v0.3.0 (18 December 2026)

v0.3.0 finishes the draft: every module in the Figma design has a working screen backed by the API and database. The focus of this release is the system's features; security hardening was out of scope on the owner's request.

| Area | Status in v0.3.0 |
|---|---|
| Users and access | Sign in and out, four roles (admin, store manager, staff, farmer), store scoping, add, enable and disable accounts, profile and password change |
| Products | Catalog with categories, SKU, unit, price, description, reorder level, preferred supplier, active flag; add and edit; CSV export |
| Inventory | On hand, reserved and available stock; stock in and out with reasons; movement ledger per product and store-wide; low and out-of-stock alerts |
| Suppliers | Directory, add and edit, contact and lead time, supplier page with purchase history, spend, rejected units and products supplied |
| Procurement | Multi-line purchase orders, draft, approve, delete draft, partial and full receiving with rejected units, lot and expiry; delayed POs flagged |
| Customer orders | Farmer cart and checkout (pickup or delivery), confirm, pack, dispatch, deliver or hand over, payment status, cancel with stock release, returns; status timeline |
| Delivery | Delivery board with for dispatch, out for delivery, delivered and delayed; courier, vehicle and expected date |
| Demand forecasting | Next-month forecast per product (blend of last 30 days and 90-day monthly average), suggested order quantity after stock and open POs, demand level, category trend, PO created from suggestions |
| Monitoring | Role dashboards for manager, staff, farmer and admin; notifications |
| Reports and analytics | Sales, procurement, inventory value, fulfilment rate, monthly sales vs procurement (6 months), top products, sales by category, filters, CSV export |
| Stores | Admin store management, store settings for managers, farmer store directory |
| Audit | Activity log of changes |

## Tests

- `tests/` (SQLite): 36 workflow and regression tests pass.
- `tests/test_postgres.py`: passes on PostgreSQL 16 with the Supabase schema and the restricted runtime role.
- Every API call the frontend makes was checked against both SQLite and PostgreSQL, and each role's screens were clicked through in a headless DOM (jsdom): navigation, dialogs, product, supplier, PO, receiving, stock movement, order processing, dispatch, checkout, store and user management.

## Not done

- Not checked in a real browser or on a phone; layouts follow the Figma frames but were not compared pixel by pixel.
- The live Supabase project was not reachable from the build environment, so the v0.3 schema has not been applied there yet (see SUPABASE_SETUP.md).
- Security hardening (rate limiting, password reset, production session handling) was left out on purpose.
- Product photos, lot-level stock and email or SMS notifications are not included.
