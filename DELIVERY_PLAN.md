# AgriGrow SCM — delivery plan and release gates

**Owner:** Project Manager workstream, with analysis, design, engineering and QA workstreams.  
**Baseline:** AgriGrow SCM project management plan, analyst-to-UI/UX handoff and full-stack developer handoff (v1.0, 17 December 2026); see `IMPLEMENTATION_STATUS.md` for the screen and requirement trace.  
**Current state:** development increment; not a production release. SQLite and disposable PostgreSQL CI regression tests provide development evidence, not validation of the live Supabase connection, deployed environments or all 39 mandatory screen references.

## Delivery decision and scope

The user has selected Supabase as the authoritative operational database. Preserve the current responsive web and FastAPI contracts while migrating to PostgreSQL; do not silently use SQLite for deployed data. The existing application stack substitutes for some proposed handoff technologies; preserve business behavior and document architecture deviations rather than claiming technology parity.

Complete the Must requirements (FR-01–10), shared farmer/store/admin workflows, and NFR-01–06 before release. FR-11–13 (forecasting, reorder recommendations and supplier scorecard) remain conditional on reliable real-world data and validation. No speculative automated supplier ordering, integrated card payments, GPS routing, native app, or unsupported claims of forecasting accuracy.

## Prioritized delivery checklist

**Revised priority ordered by the user (18 December):** Phase 1: complete the frontend and all mandatory role screens/navigation, with honest pending states; Phase 2: implement and connect missing workflows to the Supabase-backed API, including data model and business rules; Phase 3: backend hardening/security, operational and release checks. Existing role/tenant, integrity and credential protections remain mandatory at every phase. The table below lists work packages and previous risk/criticality labels, not execution order.

Frontend integration is recorded in `SCREEN_COVERAGE.md`. The 39 mandatory references are represented by views or clearly identified unavailable states; browser responsive/accessibility testing and missing functionality are not yet complete. The first Chromium smoke gate is verified (4/4 cases passed, run 50213062900) for selected journeys at 360, 390, 768 and 1440 px. Next priority: expand detailed interaction/exception coverage and visual design review where feasible before implementing missing API features.

| Priority | Work package / owner | Acceptance evidence required |
|---|---|---|
| P0 — platform | Engineering: create versioned PostgreSQL schema and migrations; configure server-side Supabase connection and environment separation; isolate development fixtures. | Migration on empty **test/staging** database; rollback/reapply or recover test; service starts with Supabase; deployed health check identifies backend; no demo records/credentials in production. |
| P0 — integrity | Analyst + Engineering: enforce tenant boundaries, active-store checks, role rules, price snapshots, nonnegative quantities, atomic entry/ledger updates and idempotent mutations under concurrent requests. | API authorization and PostgreSQL race tests; last-stock request cannot oversell; receipt/issue/return posted once; failed transaction leaves no partial update; per-listing stock reconciles. |
| P0 — access | Engineering + QA: production authentication, rate limiting, session expiry/revocation, reset/password workflow, authorized account provisioning and active role changes; keep DB credential server-side. | Negative tests for expired sessions, weak/invalid credentials, unauthorized scope, disabled store/account, role escalation and direct object IDs; no PII/secrets in logs or source. |
| P1 — catalog & stock | Analyst + UI/UX + Engineering: listing detail/edit/store filter, SKU/pack/unit policy, stock adjustments with reason/review, low-stock/expiry/lot detail and cycle counts. | AT-02–03 and screen F01–F02/S02–S08 linked to functional states; accepted changes preserve audit/stock balances; expiry and returns follow configured policy. |
| P1 — purchasing | Analyst + Engineering: supplier maintenance, multi-line PO, approval, accepted/rejected/partial receipts, outstanding quantities, detail and backorder/closure. | AT-04: 60+40 of 100 closes once; over-receipt blocked; rejected stock not added; lot metadata/accepted quantities and ledger evidence reconcile. |
| P1 — selling & fulfillment | UI/UX + Engineering: farmer cart and separate checkout/confirmation/order detail, resilient retry with stable idempotency key, authorized confirmation/preparation/handover, cancellation/return inspection. | AT-05–08: line price snapshot immutable, farmer sees own order, active store enforced, offline payment independent of fulfillment, permitted state transitions only, return bounded by original accepted units. |
| P1 — management | Engineering + UI/UX: store profile/settings, staff role assignments, administrative store enable/disable, notifications, read-only audit filters and minimum necessary admin data. | AT-01/09: manager scope and staff grants tested; disabled memberships cannot act; audit identifies actor/time/entity/action/reason and prior/new values; no deletion or private cross-store exports. |
| P1 — analytics | Analyst + Engineering: KPI dictionary and date/store/category filters, approved source views, sales/order/inventory/procurement drill-downs and same-scope CSV, refresh timestamps. | AT-10: dashboard and CSV totals reconcile to transaction fixtures; denominator and units are labeled; no-data is separate from zero; no private-source leakage. |
| P1 — responsive UX | UI/UX + QA: screen-ID-to-route matrix for all 39 mandatory references; phone-first farmer flow, desktop store/admin queues, loading/error/empty/success states, keyboard accessibility and user-visible recovery. | Tested on 360/390, 768, 1024 and 1440 px widths; keyboard traversal/focus; readable charts/tables; accessible names and status feedback; recorded screenshots against available written design spec. |
| P2 — release hardening | QA + Engineering + PM: CI checks, staging configuration, monitoring, load tests, backup/restore and rollback rehearsal, runbook and user guides. | AT-14–16 against actual staging; test report, no critical/high open defects, recovery proof and documented deployment/rollback. |
| Conditional | Analyst + BI: validate demand history, stockout flags, reorder inputs and supplier lead times. | At least the proposed 12 usable weeks per SKU/store, time-ordered validation beats naïve baseline and WAPE ≤20% before forecast is enabled; insufficient-data UI otherwise; recommendations never auto-create a PO. |

## Iterative review loop

1. Use a small, reviewable change with explicit requirement and acceptance IDs.
2. Run lint/syntax, Python tests, PostgreSQL integration tests (when available), and relevant browser regression. Every mutation must be tested for replay and rejected cases.
3. Record failures in the issue log (requirement, severity, reproduction, expected/actual, owner, fix and rerun evidence). **Fix → rerun → review** until the acceptance check passes; avoid disabling checks to achieve green status.
4. Update `IMPLEMENTATION_STATUS.md` with actual—not inferred—status and retain commands/test outcomes.
5. Commit source, migrations and test evidence without live credentials, seeded personal data, or generated database dumps. Publish only changes supported by observed evidence.

## Release gates (all must pass)

| Gate | Pass condition | Evidence at this increment |
|---|---|---|
| G1 — data and environment | Supabase is reachable from staging/deployment through TLS; versioned migration succeeds; no fallback to SQLite; environment uses isolated test data and secrets are not committed. | Initial migration applied; 14 private tables and denied anonymous/authenticated reads verified. Restricted runtime connection and staging health still pending. |
| G2 — Must functional scope | Every FR-01–10 and mapped mandatory screen/state is checked; core workflows pass with representative data. | All 39 references are mapped to integrated views or explicit unavailable states. Functional coverage remains partial. Five real Chromium smoke flows passed (50220368100, 50220657200), including fulfillment, cancellation and same-request recovery after a committed return response was lost. Procurement cross-role and lost-response acceptance added; corrected CI run 50228124333 passed all six Chromium scenarios, local regression and disposable PostgreSQL. Catalog/stock cross-role acceptance now passes: CI run 50235477238 passed all seven real Chromium scenarios, local regression and disposable PostgreSQL, including unconfirmed listing review, same-key adjustment retry, reserved stock and immutable farmer price snapshot. Store/admin/staff/audit acceptance now passes: CI run 50243432964 passed all eight real Chromium scenarios, local regression and disposable PostgreSQL, including interrupted onboarding and deactivation review, session revocation and scoped audit history. BI reconciliation and scoped exports now pass: corrected CI run 50252109327 passed all nine real Chromium scenarios, local regression and disposable PostgreSQL, including manager/admin totals, current inventory, accepted procurement and filtered CSV. Shared account and notification acceptance are next. Staging acceptance remains pending. |
| G3 — integrity/security | PostgreSQL concurrency, isolation, replay, audit/ledger reconciliation, unauthorized object/role/tenant access, input validation, credential safety and session lifecycle all pass. No critical/high security defects. | CI run 50166547010 passed SQLite and disposable PostgreSQL checks, including receipt validation/role scope. The stock/order replay authorization fix passed local regression and disposable PostgreSQL CI run 50177255824. The frontend/browser baseline passed CI run 50213312189; the order recovery follow-up adds duplicate-safe same-payload retries and passed local regression, disposable PostgreSQL and real Chromium in run 50220368100. Live security review remains pending. |
| G4 — NFR/accessibility | Proposed p95 ≤2 s under representative 50-user workload; keyboard/mobile checks on specified widths; uptime measurement and observability configured. | Not verified on staging. |
| G5 — continuity | Daily encrypted backup, tested restore with RPO ≤24 h/RTO ≤4 h, rollback rehearsal, operational runbook and support ownership. | Not verified. |
| G6 — user acceptance | Product Owner/store/farmer representative pilot exercises and regression evidence; 100% Must tests pass; no open critical/high defects, tracked lower-severity workarounds. | Not performed; automated testing is not equivalent to UAT. |

**Blocking dependencies:** (1) access to the Supabase project/database and the staging service environment; do not commit or expose connection credentials, (2) actual migration execution and PostgreSQL-specific workflow validation, (3) approved policy decisions for pack/base units, expiry, adjustments, delivery, rejected quantities and returns, (4) realistic data and verified KPI definitions, (5) visual and production operational validation. If a dependency is missing, continue independently on unaffected tasks with conservative defaults, but mark affected gates blocked; do not claim completion or production readiness.

## Definition of done for each issue

- Requirement/screen/acceptance trace recorded and relevant business rules implemented.
- Server-side authorization, transactional consistency and validation verified; UI communicates errors without losing recoverable input.
- Positive, negative, duplicate/retry and concurrent cases tested as applicable.
- Source and schema migrations documented and committed; no secrets.
- QA evidence recorded and regressions rerun; unresolved limits explicitly listed.

**Release status:** continue incremental engineering and review. A production go-live is not established until every gate passes.
