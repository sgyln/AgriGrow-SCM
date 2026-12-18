# Requirements traceability and release status

**Baseline:** AgriGrow SCM Project Management Plan(1).docx v1.0; AgriGrow SCM - UI UX Design Handoff.docx v1.0; AgriGrow SCM - Full Stack Developer Handoff.docx v1.0, dated 17 December 2026. All approvals in the documents are proposed/pending. This is a first working software increment, not sponsor go-live approval.

| Requirement | v0.1 implementation | Remaining work |
|---|---|---|
| FR-01 / AT-01, C01–C04 | Role authentication, session expiry, sign-out, server-enforced scoped API, account and notifications | Rate limiting, password reset, invitation/onboarding, user/role editing, stronger session management, multi-membership model, active store enforcement for private routes |
| FR-02 / AT-02, F01–F02 S02–S03 | Listing catalog, SKU/category/unit/price, active toggle, search/filter, add to cart, price snapshots | Full listing editor, product detail route, store filter, pagination, product photos and pack conversion |
| FR-03 / AT-03, S04–S08 | Inventory, reserve/on-hand/available, ledger, adjustment reason, low-stock overview | Lot-level balances and allocations, expiry alerts, approved adjustment queue/acknowledgement, cycle counts and notifications |
| FR-04 / AT-04, S11–S15 | Supplier create/list, single-line PO draft/approve, receive accepted/rejected with lot metadata, partial receipt, duplicate protection | Multi-line POs, supplier/PO edits, receipt detail/lots validation, closing rejected/backorder policy, supplier document/export |
| FR-05 / AT-05, F03–F05 | Single-store cart, quantity and price validation, atomic reserve, order list confirmation | Separate checkout/confirmation routes, explicit fee and contact policy, timeout recovery UI/persistent idempotency keys |
| FR-06 / AT-06, S16–S20 | Confirm, ready, handover, pre-issue cancel, accepted return, immutable issue/reversal ledger | Dispatch-specific state, return inspection entity, rejection workflow, richer handover evidence, versioning |
| FR-07 / AT-07 | Pickup or manual delivery, offline paid/unpaid independently recorded, handover note | Separate event/payment history and approved delivery policy |
| FR-08 / AT-08, F06–F07 | Farmer own order history, role scope, in-app order notifications | Low-stock notifications, timestamps/history detail and deep links |
| FR-09 / AT-09, S23/A04 | Scoped append-only app-level audit for critical operations; ledger | Before/after and request IDs, database append-only enforcement, audit filters and controlled admin PII |
| FR-10 / AT-10, S21–S22/A05 | Server-derived net sales, order status, inventory snapshot, procurement, filters/report, CSV sales export | All approved KPI definitions and denominators, source data drilldowns, stockout and accuracy metrics, hourly refresh, stale status and broader exports |
| FR-11–13 / AT-11–13 | Disabled per conditional scope | Forecast feasibility, reorder formulas, scorecard only after validation and approval |
| S09–S10/A01–A03 | Platform/store overview, store creation and account visibility | Store settings, enable/disable, staff admin and role invitations |
| NFR-01–06 / AT-14–16 | PBKDF2 password hashing, bound SQL parameters, bearer authorization, responsive CSS, automated tests | Production auth/security review and rate limiting, TLS, restore proof, CI, monitoring, PostgreSQL, browser/a11y/performance and UAT |

## Tests and known limitations
- Automated: Python integration tests (seven cases) and JavaScript syntax parse. No browser screenshots or real-device visual sign-off.
- The current UI groups actions into pages and dialogs rather than implementing each of the 39 screen references as a separate route.
- Idempotency records exist server-side, but UI timeout/reload recovery is not complete. Do not submit real transactions.
- Fixed integer base units; no pack- or lot-specific availability. Receipt lot/expiry values are stored as metadata only.
- Report data is development fixture data; actual demand history and KPI denominators are not provided. No unsupported forecast or invented accuracy/fulfillment rates are presented.
- Sale net amount is attributed to completion date even after return; confirm financial period and fiscal policies with Product Owner.
- Platform admin visibility and retention policies, password-reset email, user provisioning, and regulatory/product-handling requirements remain unresolved.
- Known demo credentials, in-browser session storage, no authentication rate limiting, default HTTP local serving, and no TLS/restore/recovery proof mean this must not be published as a live business system.
- No approved migration, Figma frame mapping, security penetration test, 50-user load benchmark, backup/restore rehearsal, or sponsor/PO acceptance exists yet.

## Recommended next engineering stages
1. Approve ERD, product units, stock-issue moment, role permissions and screen-to-Figma mappings.
2. Stand up React/Tailwind, Django/DRF, PostgreSQL, versioned migrations, CI and test environments; port the service contracts and use PostgreSQL row locking.
3. Complete mandatory account, catalog/lot, procurement, delivery, reporting, and exception screens with full error and loading states.
4. Validate receipt/order/payment events and data mart reconciliation against approved fixtures; add metric definitions, refresh and export coverage.
5. Audit access, add rate-safe auth, security headers, backup/recovery, responsive accessibility and performance checks, and obtain UAT sign-off before release.

## v0.2.0 Supabase migration increment

- Supabase PostgreSQL is now the default database backend; local SQLite requires an explicit setting and is disabled in production mode. Private schema migration, dedicated runtime role instructions, secure first-admin bootstrap and server-side configuration instructions are included.
- Backend preserves transaction-safe order reservations via a PostgreSQL advisory transaction lock, integer money, idempotency and scoped store access; PostgreSQL concurrency has an automated CI test but is not yet verified here.
- Added account provisioning and user/store activation controls, password-attempt throttling, rejection of malformed IDs/dates, credential-safe validation responses, security headers and production-safe UI with demo data and login disabled. Actual Figma review, all original 39 screen references, testing on connected Supabase, security/performance review and production readiness remain pending.
- See SUPABASE_SETUP.md and DELIVERY_PLAN.md. This update is not evidence of a successfully applied Supabase migration or a deployed production service.

## Access-control consistency follow-up (17 December 2026)

- FR-01 / AT-01 and NFR-01 / AT-14: protected operations now verify that the session remains valid and the actor's role and store still match inside the operation transaction. Mutation checks run after the shared write lock; PostgreSQL writes explicitly use READ COMMITTED and reads use a consistent REPEATABLE READ snapshot. Local SQLite reads also begin an explicit snapshot.
- Regression coverage includes captured identities after account deactivation, scope changes, session expiry and sign-out; revoked identities cannot read private inventory, replay an earlier adjustment, create a new idempotency record or change stock. The disposable PostgreSQL suite now also tests a pre-authenticated manager attempting an adjustment while store deactivation commits.
- Local quality checks: 30 passed, 1 PostgreSQL test skipped because no disposable database was configured; Python and JavaScript syntax checks passed. The baseline and access-revocation commits passed SQLite and disposable PostgreSQL CI (GitHub runs 50091226658 and 50142687361).
- Live Supabase migration was applied and the 14 private tables were verified with anonymous/authenticated read access denied. The application's live database connection and restricted runtime credentials remain unconfigured; no live data was changed in this follow-up.
- Remaining release gates: secure credential provisioning, password recovery, completion of mandatory UI/BI workflows, staging end-to-end verification, performance/accessibility/backup rehearsals and UAT. This is not production release approval.

## Account password rotation (18 December 2026)

- FR-01 / AT-01, C03 and NFR-01 / AT-14: every signed-in role can change its own password from Account. The current password is required and verified with a constant-time hash comparison. New passwords must be different, nonblank and 12–256 characters; password inputs are not persisted in browser storage.
- Six incorrect current-password attempts within five minutes trigger a persistent, account-scoped throttle shared across sessions. A successful operation rotates the salted hash, revokes every session for that account (including the initiating session), clears the change-attempt bucket, and writes a nonsecret audit event atomically. The user must sign in again. No schema changes or new grants are required.
- Tests cover unauthorized, malformed, cross-account-targeted, weak and repeated passwords; incorrect-current-password throttling; atomic rollback on audit failure; session revocation; competing password changes; and login using the new password. Local SQLite tests and syntax checks passed (33 tests, 1 disposable PostgreSQL test skipped locally). An updated disposable PostgreSQL test covers password change with the existing restricted role; CI must verify it after commit.
- This implements signed-in password rotation, not forgotten-password recovery (C02). Recovery email delivery, token lifecycle, verified user identity, UAT and production connectivity are still pending. No live credentials, production records or access grants were modified.

## Purchase-order detail and receipt integrity (18 December 2026)

- FR-03–04 / AT-03–04, S05 and S12–S15: managers and staff can filter purchase orders by supplier, status and expected-by date; open store-scoped details; review ordered, accepted, cumulative rejected and outstanding units; inspect receipt references, lots, expiry and notes; and open the product's stock ledger. Staff cannot read the structured purchase cost. A receipt preview explains stock and outstanding balance changes and the success message identifies the receipt.
- Receipt validation rejects malformed or overlong metadata and invalid calendar dates; rejected units require a reason and never increase stock. Replays remain scoped to the actor's current store and redact cost for staff, including snapshots originally saved by a manager. Receipt history reconciles accepted units with the purchase order; the detail UI warns on mismatch and suppresses its receiving action. No schema or grant changes.
- Local regression: 34 passed and 1 disposable PostgreSQL test skipped (35 discovered). Python compile and JavaScript syntax checks passed. Tests cover role/store isolation, malformed metadata leaving stock/receipts/idempotency unchanged, partial/complete receipts, ledger references, replay, and role/store change after an earlier receipt. The disposable PostgreSQL suite adds procurement and receipt checks using the same restricted role. CI verified the receipt and password increments (runs 50166547010 and 50154888081 respectively), including the disposable PostgreSQL gate.
- Scope remains single-line purchasing and receipt metadata, not lot-level allocation or expiry enforcement. Rejections remain outstanding under the existing behavior; closure, backorder and product expiry policy require agreement. Real-device, accessibility and browser visual verification, staging connectivity, environment/restore/recovery tests and UAT remain release blockers. No live database records, credentials or privileges were changed.

## Current-membership authorization for idempotent stock and order actions (18 December 2026)

- FR-01, FR-03, FR-05–09 / AT-01, AT-03, AT-05–09 and AT-14: a targeted P0 security review found that stock-adjustment and order-action retries could return actor-keyed cached results after a store reassignment or role downgrade, because the current object/action checks were inside the first-write callback. The test reproduced a manager-only return replay returning HTTP 200 after the actor became staff.
- Fixed both endpoints to authorize the current listing/order scope and applicable action role inside the authenticated transaction before lookup of an idempotency record. Same-store permitted retries still return their original successful response, even after later status changes; status/quantity checks still apply to fresh mutations. Existing receipt replay redaction/scope and farmer-only order creation remain unchanged.
- Added a local regression covering adjustment, confirm, prepare, handover, payment, return and cancellation replays, role downgrade, cross-store reassignment, changed payload/new key, farmer/admin denial and unchanged balances, orders, ledger, audit, notifications and idempotency records. Membership changes occur only in synthetic test databases. Added PostgreSQL checks for the same authorization boundaries and transactional state under the existing restricted runtime grants.
- Validation: new targeted test failed on the pre-fix source and passed after the fix. Full local suite: 35 passed and 1 disposable PostgreSQL test skipped (36 discovered). Python compile and JavaScript syntax checks passed. Updated PostgreSQL CI result is pending at commit time. No UI, schema, production records or privileges changed.
- Remaining gates: production-recovery/credential and staging configuration, unfinished purchasing/order/catalog/management/BI workflows, visual/accessibility/performance checks and recovery/UAT evidence. This fix is not a release authorization.


## Frontend-first integration (18 December 2026)

- Revised delivery order: complete frontend role screens and navigation, then connect remaining workflows to Supabase via FastAPI, then backend security/release verification. No existing authorization, integrity or credential protections were relaxed.
- The modular frontend now maps all 39 mandatory handoff references in SCREEN_COVERAGE.md, covering shared account/recovery/notification states, farmer browsing/product/cart/checkout/confirmation/orders, manager and staff inventory/catalog/alerts/adjustments/fulfillment/purchasing, and admin store/user/audit/analytics workspaces. Dedicated detail/action views, mobile farmer navigation, store/admin sidebar, role-scoped hash routes, filters and accessible status labels replace the main modal-based workflows. Direct action/confirmation links restore detail rather than initiating a mutation.
- Uses only existing API contracts. C02 recovery, S07 review queue, S09 editable settings, multi-line purchasing, stock lots/expiry allocation, supplier/profile/role updates, return inspection and expanded analytics still need APIs/policy; unavailable functionality is explicitly identified. No fake live records, unconfirmed success, invented timestamps or unsupported forecasts. Existing stack retained; Figma fidelity not verified.
- Farmer checkout retry uses an unchanged idempotency key and does not store contact/address in browser recovery storage; receipt and adjustment uncertain requests retain the same payload/key in the current session, with recovery actions from detail even if stock/status has changed. Receipt and adjustment recovery does not survive a full reload. No new API routes, production record changes, schema or permission changes.
- Validation: 12 Node VM contract cases (fixture-driven, not DOM/browser), all frontend scripts syntax checked, 37 Python tests discovered (36 passed including the Node CI gate; one disposable PostgreSQL test omitted locally). Pre-increment CI run 50177255824 passed the SQLite and disposable PostgreSQL gates. New branch CI must be verified after committing. Browser screenshots, real device, keyboard accessibility and Figma comparison remain unverified because available system Chromium is missing its executable and Playwright has no packaged browser.
- Next: finish visual and interaction acceptance for frontend; connect missing mandatory workflows and scoped Supabase staging runtime; only then perform planned security/release gates. No merge or deployment.


## Real-browser frontend acceptance gate (18 December 2026)

- The frontend integration and test commit passed GitHub CI (50204943844 and 50205019114, SQLite and disposable PostgreSQL). No production readiness is implied.
- Added four opt-in Playwright Chromium tests against an isolated, loopback-only SQLite development server: farmer search/detail/quantity/checkout/order and reload, manager navigation/report/adjustment safe reload, staff navigation and posted receipt, platform-admin navigation/store/account drill-down. Tests also check document width, actual JavaScript/DOM, keyboard skip and drawer focus, and absence of uncaught browser errors. Test data come only from the existing synthetic local SQLite seed. No production URL or database parameter is accepted.
- Corrected the small-screen workspace grid's intrinsic sizing and mobile drawer keyboard interaction (visible tap targets, modal semantics, focus containment and Escape focus restore). Scoped to UI; existing API authorization and database logic untouched.
- Local Chromium launch remains unavailable; the official browser download failed with ECONNRESET. The local JavaScript and Python suites can run without the opt-in browser gate; CI installs pinned Playwright with a disposable Chromium binary and explicitly enables it. Browser execution evidence must be obtained from the resulting CI run, not inferred from compilation or fixture tests. No real-device or Figma fidelity claim.
- Remaining: verify Chromium gate and any visual defects, complete unsupported workflows and scoped Supabase staging runtime, then security and release acceptance.
- Local validation: 13/13 Node fixture cases passed (includes drawer state/focus regression). Full local Python discovery ran 41 test cases: 36 passed, five explicitly skipped (four Chromium acceptance cases and the disposable PostgreSQL case unavailable locally).

- CI run 50212744385: setup, local regression, disposable PostgreSQL and Chromium installation passed. Actual Chromium manager workspace passed; mobile farmer detail navigation and responsive admin/staff table layouts failed. The next fix removes duplicate blur-triggered filter rerenders (which can replace the clicked result button between pointer-down and pointer-up) and constrains wide-table grid tracks/wrappers without hiding table content. Browser overflow diagnostics now name the offending layout elements. All four browser cases must pass before frontend smoke acceptance is marked complete.

- Follow-up fix commit f76f1106411b39cad8f90dd30fdbcf533ea53b48 passed GitHub Actions run 50213062900: **4/4 real Chromium acceptance cases passed** at the tested viewports, alongside local regression and disposable PostgreSQL. This verifies the targeted mobile navigation, responsive table, keyboard drawer, farmer checkout and staff receipt flows against synthetic SQLite seed data; it does not establish every screen state, real-device behavior, WCAG conformance, Figma parity or live Supabase/staging readiness.
