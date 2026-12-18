# AgriGrow SCM — mandatory screen coverage and frontend QA

Baseline: the approved-for-development working references are the **proposed** system analyst UI/UX design handoff v1.0 (17 December 2026, pp. 2–6) and full-stack developer handoff v1.0 (pp. 3–6). Neither document is evidence of stakeholder acceptance or verified Figma fidelity. This matrix maps **all 39 mandatory screen references**; the three conditional analytics references are separate.

## Frontend-first sequencing

1. Complete role-specific navigation, content and interaction states for the 39 mandatory screen references, retaining the existing authenticated API and store scope; use dedicated screen states instead of burying major workflows in generic dialogs.
2. Connect supported backend operations and test the complete farmer-to-store order, inventory and procurement journeys. Clearly identify any absent API, schema field, or unresolved policy without simulating success.
3. Complete missing backend features, further security hardening, live-environment/recovery/performance checks and release acceptance. Existing auth and data-integrity controls must remain intact throughout.

**Status semantics (18 December 2026):** all 39 mandatory references now have a dedicated view or explicit screen state in the integrated frontend. This is structural coverage, not completion of all features: the current API-backed operations are connected; unavailable operations show explicit limitations instead of fake data or simulated success. The role navigation and selected drill-down/action paths have passed fixture-driven component tests. Selected browser-rendered journeys are now verified; complete interaction, visual and accessibility acceptance remains outstanding. The handoff paths are illustrative, not implemented server routes. Actual navigation uses role-scoped `#/<page-slug>[/id]` hash routes on the root document; shared sign-in/reset are root shell states; reports use tabs and store action screens share a detail/action route. Reloading action/confirmation links safely restores the corresponding read-only detail. Figma draft frames are now located and three inspected (see 19 December draft review below); full visual comparison and approved screenshots remain outstanding.

## Shared and farmer workspace (11)

| ID / screen | Handoff route (proposed) | Observed baseline | Frontend-first coverage / gaps |
|---|---|---|---|
| C01 Sign in | `/sign-in` | `login()` (root shell), sign-in and local demo actions, inline API error | Shared shell: authenticated sign-in, password visibility, single-flight credential/demo actions, pending/error feedback, session-expiry notice; original Figma sign-in assets, phone-first form and failed-login focus/masking (see evidence below). |
| C02 Password reset | `/password-reset` | Missing. Signed-in change-password is not reset. | Shared shell: focused branded reset/help screen explains current limitation and returns to the email field; no working recovery until reset token/email delivery API and identity policy exist. |
| C03 Account | `/account` | Account page, name/email/role/database, change password and sign out | Shared shell: account details, current-password validation, confirmation, explicit sign-in after confirmed/uncertain rotation and local sign-out on unavailable service; editable preferences/privacy/registration require policy or API. |
| C04 Notifications | `/notifications` | Notifications page and mark-all-read | Shared shell: scoped inbox, filtered empty/read/unread states, explicit refresh, guarded loads and server-confirmed mark-all-read with retry; order detail links use existing authorized API. Low-stock notices and structured notification targets need backend support. |
| F01 Browse | `/browse` | Browse cards, search/category; price/unit/available | `farmer-ui.js` implemented: store/category/stock filters and accessible search; no invented listing data. |
| F02 Product detail | `/products/:listingId` | Missing dedicated screen; card add action | `farmer-ui.js` implemented: details, SKU, price, unit and quantity selector from eligible listing list; product photos/pack conversions need approved data. |
| F03 Cart | `/cart` | Cart page, increase/decrease/remove, single-store check, total | `farmer-ui.js` implemented: refreshed prices and availability, explicit conflict and cross-store confirmation; no reservation until checkout. |
| F04 Checkout | `/checkout` | Checkout modal; pickup/delivery, contact/address, cash/bank transfer | `farmer-ui.js` implemented: full-page checkout, line review, input validation, pending/error/retry; backend currently no fee policy or structured line-specific conflict. |
| F05 Order confirmation | `/orders/:id/confirmation` | Toast and jump to Orders only | `farmer-ui.js` implemented: use actual POST response reference/status, order detail link; never show success on timeout. |
| F06 My orders | `/orders` | Orders table for farmer, details modal | `order-ui.js` implemented: own-order search/date/status filters and link to detail. |
| F07 Order detail | `/orders/:id` | Order modal, item totals/payment/fulfillment, eligible cancel | `order-ui.js` implemented: dedicated detail and server-known milestone timestamps; intermediate milestone history and return initiation need policy/events. |

## Store workspace: catalog, stock and access (10)

| ID / screen | Handoff route (proposed) | Observed baseline | Frontend-first coverage / gaps |
|---|---|---|---|
| S01 Store overview | `/s/:sid` | Overview, KPI summaries and links | `bi-ui.js` implemented: useful store dashboard and task links, actual report values and refresh; role-appropriate staff summary. |
| S02 Listings | `/s/:sid/listings` | Catalog, SKU/name search, existing listing details and action | `management-ui.js` implemented: searchable/filterable list, stock/category/status, listing details; pack conversion unavailable. |
| S03 Listing form | `/s/:sid/listings/new` or `/:id/edit` | Create/edit dialogs; edit currently price, threshold, active | `management-ui.js` implemented: dedicated editor, explicit allowed fields and manager review of unconfirmed writes; SKU/name/category/unit edits and pack sizes not supported by current PATCH. |
| S04 Inventory | `/s/:sid/inventory` | Inventory table with on-hand/reserved/available, price, status, search | `management-ui.js` implemented: filter/category/status, explicit canonical unit and stock flags. Expiry quantities not tracked per batch. |
| S05 Inventory detail | `/s/:sid/inventory/:id` | Ledger modal, no dedicated balance detail | `management-ui.js` implemented: current stock summary, read-only dated movement ledger/reference/actor/reason. Batch quantities unavailable. |
| S06 Adjustment | `/s/:sid/inventory/:id/adjust` | Authorized manager adjustment dialog, qty/reason, current balance | `management-ui.js` implemented: before/after preview, reason, explicit authorized submit and stable same-request recovery; reserved-stock removal blocked in preview; only manager direct correction currently supported. |
| S07 Adjustment review | `/s/:sid/adjustments` | Missing pending-review workflow | `management-ui.js` implemented: honest review/policy state and posted adjustment history where available; no fabricated pending requests; queue and approve/reject APIs missing. |
| S08 Stock alerts | `/s/:sid/stock-alerts` | Low-stock indicators and dashboard summary | `management-ui.js` implemented: actionable low/zero stock queue, threshold, detail links. No expiry allocation or alert acknowledgement endpoint. |
| S09 Store settings | `/s/:sid/settings` | Store name/scope in workspace header; no settings screen | `management-ui.js` implemented: existing store identity/preferences information; store-profile contact/hours/policies and scoped settings mutations need API. |
| S10 Staff & roles | `/s/:sid/staff` | Staff list, create staff, activate/deactivate | `management-ui.js` implemented: scoped search/profile/dedicated staff creation and activation/deactivation review; invitation, assignment updates and permission grants not supported yet. |

## Store workspace: procurement and order fulfillment (10)

| ID / screen | Handoff route (proposed) | Observed baseline | Frontend-first coverage / gaps |
|---|---|---|---|
| S11 Suppliers | `/s/:sid/suppliers` | Suppliers list and create dialog | `management-ui.js` implemented: searchable list/detail, scoped create/edit, active toggle, optimistic concurrency snapshot, and review of unconfirmed/stale changes. Inactive suppliers are excluded from new POs; existing PO references remain usable. |
| S12 PO list | `/s/:sid/purchase-orders` | PO list filter supplier/status/ETA, draft/create, details, receive links | `procurement-ui.js`: dedicated list with search, supplier/status/expected-by date filters; staff cost/approval UI excluded. |
| S13 PO editor | `/s/:sid/purchase-orders/new` or `/:id/edit` | Create draft modal for single product, cost, qty, ETA | `procurement-ui.js`: dedicated draft form and review totals; multi-line and draft-edit API are unavailable. |
| S14 PO detail | `/s/:sid/purchase-orders/:id` | Detail modal: ordered/accepted/rejected/outstanding, history, ledger, role actions | `procurement-ui.js`: dedicated detail and approval views, actual scoped endpoint and unreconciled warning; status updates server-confirmed. |
| S15 Receive stock | `/s/:sid/purchase-orders/:id/receive` | Accepted/rejected, lot/expiry and reason form, preview, idempotency | `procurement-ui.js`: dedicated receive and confirmation views, quantity validation, receipt reference and same-request retry; condition, batch balances, closure/backorder policy incomplete. |
| S16 Orders queue | `/s/:sid/orders` | Orders table and detail modal | `order-ui.js` implemented: filter/search by date/status/reference, customer fields only as returned, task actions. |
| S17 Order workspace | `/s/:sid/orders/:id` | Details modal with price snapshots, roles/status actions | `order-ui.js` implemented: dedicated workspace and actual transaction statuses; no fabricated reservation records. |
| S18 Handover/payment | `/s/:sid/orders/:id/handover` | Handover/notes and payment dialogs, independent POST actions | `order-ui.js` implemented: explicit issue and payment review from server state; separate Dispatch/evidence reference/payment history absent. |
| S19 Cancellation | `/s/:sid/orders/:id/cancel` | Eligible state cancellation with reason and server release | `order-ui.js` implemented: quantity release preview and explicit confirmation; issued orders directed to return policy. |
| S20 Returns | `/s/:sid/orders/:id/returns` | Manager return modal for line, accepted qty/reason | `order-ui.js` implemented: inspection/eligible units and reversal preview; rejected units/inspection record not yet modeled. |

## Analytics and administration (8)

| ID / screen | Handoff route (proposed) | Observed baseline | Frontend-first coverage / gaps |
|---|---|---|---|
| S21 BI overview | `/s/:sid/reports` | Reports page with sales/order/procurement/current inventory, date/category and refresh | `bi-ui.js` implemented: clear scope/definitions, honest date/current-stock distinction and useful charts. Posted movement summaries group by current listing category, unit and movement type, including historical inactive listings. Pending KPI denominators not supplied. |
| S22 Report detail | `/s/:sid/reports/:metric` | Same reports page plus trend table and sales CSV | `bi-ui.js` implemented: detail/drill-down, accessible tables, applied and unsubmitted filters distinguished, stale report/download results guarded; Sales trend and stock-movement breakdown CSV endpoints use applied filters; other metric exports pending. |
| S23 Audit | `/s/:sid/audit` | Read-only store-scoped list (latest 300), actor/date/entity/action/reason | `management-ui.js` implemented: server-side read-only scoped filters, cursor paging and directly authorized record detail; before/after snapshots missing. |
| A01 Admin overview | `/admin` | Overview dashboard with aggregate report summary | `bi-ui.js` implemented: authorized aggregate and onboarding/health status using supported data; no invented monitoring/uptime. |
| A02 Stores | `/admin/stores` | Create/enable/disable store and location | `management-ui.js` implemented: list/detail, dedicated onboarding and status confirmation, current-record review after unconfirmed responses; profile/owner assignment updates absent. |
| A03 User & role control | `/admin/users` | User list, provision role/store, activate/deactivate | `management-ui.js` implemented: role/status/search/profile, dedicated provisioning and status confirmation, current-record review; modify membership/role, invitations absent. |
| A04 Platform audit | `/admin/audit` | Same read-only Audit page, platform scope | `management-ui.js` implemented: server-side read-only filters, platform/store scopes, cursor paging and individually authorized detail; avoid unnecessary PII; backend security/retention controls remain release gate. |
| A05 Aggregate BI | `/admin/reports` | Date/category filter, aggregate reporting and sales CSV | `bi-ui.js` implemented: explicit aggregate scope, metric details and applied-filter sales CSV; admin-only store filter narrows all report sections and sales CSV; aggregate default, existing store names/status, applied scope and explicit directory errors; stock movement breakdown and CSV use the same scoped filters; other metric exports unavailable. |

**Excluded from mandatory count:** X01 demand forecast, X02 replenishment recommendations, X03 supplier scorecard and optional delivery enhancements are conditional. Keep absent from navigation until reliable data, definitions, validation and approval. No synthetic forecast or automated supplier actions.

## QA strategy and current evidence

The browser must ultimately verify the design at 360/390px, 768px, 1024px and 1440px; those measurements, Figma frame comparison, keyboard focus, native form validation, dialog focus trapping, contrast and visual overflow **have not been verified here**. In this environment Playwright is installed but launching system Chromium fails because `/usr/lib/chromium/chromium` points to a missing executable; its bundled Chromium is also absent. This is an environment blocker, not a passed visual test.

Run available automated tests without touching real records:

```sh
python -m py_compile app.py database.py bootstrap_admin.py
for script in static/*.js; do node --check "$script"; done
node --test tests/test_frontend.js
AGRIGROW_DB_BACKEND=sqlite python -m unittest discover -s tests -v
```

Current local result: 12/12 frontend contract cases passed; 37 Python test cases discovered, 36 passed (including the automated Node gate), one disposable PostgreSQL test skipped locally. Prior branch CI run 50177255824 passed; this frontend increment requires its own CI result.

The frontend component smoke harness uses synthetic response fixtures and a minimal JavaScript VM, not a DOM/browser. It checks actual script registration, route render results, guarded navigation, and key action contracts where possible. It must not be described as screenshot, end-to-end, real-device, live database or accessibility proof. A fresh local SQLite database or disposable PostgreSQL fixture database must be used for write tests.

| Browser acceptance exercise | Expected behavior / evidence to collect |
|---|---|
| Shared sign-in/account states | Invalid credential and expired-session states; accessible inputs; role-specific navigation; sign-out clears private content; reset cannot pretend success. |
| Farmer path F01–F07 | Search and store/category/stock filters; details; same-store cart; checkout address conditional; actual order response; order confirmation/detail; empty states, invalid quantities and changed price/stock recovery; no duplicate submit. |
| Fulfillment S16–S20 | Manager/staff queue → confirm → prepare → handover; payment and fulfillment independent; eligible cancellation/return preview; role- and state-valid actions only; posted quantity and ledger reconcile. |
| Catalog/stock S02–S08 | Create and supported edits; protect prior snapshots; filter stock; inventory detail; before/after adjustment and reason; low/zero stock links; staff cannot adjust unless policy/API change. |
| Procurement S11–S15 | Supplier create, single-line PO draft/approve, partial + final receipt, immutable receipt/ledger references; rejected units remain outstanding; staff no cost/approve; idempotent retry. |
| Account/administration S09–S10, A01–A04 | Admin creates authorized store/users; scope and active controls; staff sees authorized own work; read-only audit filtering and detail; unimplemented settings/membership/review controls honest. |
| BI S21–S22, A05 | Current snapshot vs period metrics labeled, no-data vs zero, date/category preserved in export, sales totals reconcile, no false KPI or forecast. |
| Responsive and a11y AT-15 | Screenshots for each target width and role, no body-level horizontal overflow; labeled controls and visible focus, keyboard and Escape operation; non-color statuses; dialog close/focus return; touch targets; contrast. |
| Fail/recovery AT-01–10 | Mock 401/403/404/409/422/429/5xx/offline/timeouts; preserve safe input and correct server state; do not silently generate a new key for uncertain irreversible submissions. |

Release is not verified by frontend coverage or component tests alone. Staging connectivity, API/data completeness, role/tenant controls, production operational tests, visual review, backups/restore and stakeholder acceptance remain required.


### Browser acceptance automation (18 December)

The opt-in `tests/test_browser.py` gate runs actual Chromium on a disposable local app. At 360, 390, 768 and 1440 px it covers primary navigation for all roles, selected details, farmer checkout, staff goods receipt, report filters/drill-down, guarded reload and keyboard controls. Horizontal document overflow and uncaught browser errors are failures. To run locally with an installed Chromium:
```sh
python -m pip install playwright==1.62.0
python -m playwright install chromium
AGRIGROW_BROWSER_TEST=1 python -m unittest discover -s tests -p test_browser.py -v
```
The browser test does not accept a production URL. It starts its own loopback-only server using a fresh synthetic SQLite database and removes it after the test. Local Chromium is unavailable, but GitHub Actions run 50213062900 completed successfully after correcting filter blur and responsive layout defects: all four real-browser smoke cases passed. Automated browser smoke coverage is verified for those tested paths/viewports only. Representative screenshots, real device testing, comprehensive keyboard/contrast audits and Figma fidelity remain separate outstanding checks.

### Order workflow follow-up (18 December)

F06–F07 and S16–S20 now have an explicit unconfirmed-request detail and immutable recovery form for supported order transitions and returns. Recovery uses the original idempotency key and payload, remains visible after a transition or full accepted return, and blocks fresh actions until resolved. Permission and line checks remain in place; replays use the server's existing authorization and transaction handling. Retry state is in the current tab only. The additional 1024 px Chromium acceptance test exercises actual fulfillment/payment, a committed return with a lost response, and replay/ledger reconciliation in the synthetic disposable environment. The farmer scenario adds cancellation. Local VM regression passed (14/14); GitHub Actions run 50220368100 passed all five real Chromium cases, including the 1024 px fulfillment/lost-response path and the updated farmer cancellation at 360 px. The test verified identical retry key/body, one Issue and one Return ledger row, and no page overflow or uncaught JavaScript errors. This does not complete unsupported return inspection/refund policy or production staging validation.

### Purchasing follow-up (18 December)

S11–S15 have expanded cross-role acceptance and honest recovery states: the manager can review a draft with an uncertain response and matching current references without automatic resubmission, approval refreshes current status, and staff can retain and retry the exact original receipt after an uncertain response even if the order becomes fully received. Input and actions are locked in flight; no cost data is added to staff screens. Current-tab recovery does not survive reload. Local fixture tests 16/16 passed; the first Chromium run 50227825789 passed the five earlier scenarios but failed to locate the new supplier select by exact label. Corrected CI run 50228124333 passed all six actual Chromium scenarios, verifying supplier/draft/approval, partial and final receipts, rejected units remaining outstanding, metadata, identical retry and ledger reconciliation at the tested viewports. No new backend or live data claims.

### Catalog and inventory follow-up (18 December)

S02–S08 and F01–F02 now include a manager-only listing review gate after unconfirmed creation/edit responses, without assuming a matching SKU proves success. The stock adjustment form retains the original idempotency key and immutable payload across ambiguous responses in the current tab; current balances and ledger can be inspected before retry. In-flight locks, whole-quantity/reserved-stock validation and scoped read/result guards remain complementary to server validation. No new backend or live-data behavior is simulated. The seventh browser exercise covers actual manager creation/adjustment and review/retry, farmer reservation and immutable order price despite listing price updates, invalid reserved-stock removal, low-stock alert, and staff read-only inventory history at 1024/360/768 px. Local fixture tests 18/18 passed. GitHub Actions run 50235477238 passed local regression, disposable PostgreSQL and all seven actual Chromium scenarios, including the new cross-role catalog journey. The expiry/lot, approval queue, cycle count, acknowledgement and packaging APIs, comprehensive visual/accessibility acceptance and staging remain outstanding.

### Store/account administration follow-up (18 December)

S09–S10, A02–A04 and S23 now include role-scoped dedicated store/account provisioning and status confirmation forms, conditional store assignment and safe reload to list/detail. The UI locks in-flight writes and requires review of current scoped records after an unconfirmed change; no automatic repeats or password storage. The eighth browser workflow exercises actual admin/manager/staff interactions at 390/1024/768 px with isolated records and verifies scope, lost-response review, deactivation/reactivation, session revocation and audit history. Local fixture tests 20/20 passed. GitHub Actions run 50243432964 passed local regression, disposable PostgreSQL and all eight actual Chromium scenarios, including the cross-role administration journey. Full invitation/recovery, editable profile, audit paging/before-after data, comprehensive visual accessibility and staging remain outstanding.

### BI follow-up (18 December)

S21–S22 and A05 have report-generation and download guards, preserved draft filters when switching sections, clearly labeled applied scope, and fresh scoped CSV export. No unverified KPIs or records are fabricated. The ninth actual-browser exercise at 1024/390 px uses isolated test transactions, reconciles manager and platform totals/downloads, verifies category/date and current inventory distinction, accepted procurement quantities, empty and invalid range states and download failure/retry. Local fixture cases 22/22 passed. Corrected GitHub Actions run 50252109327 passed local regression, disposable PostgreSQL and all nine actual Chromium scenarios. Further source drill-downs, store-specific platform filters, additional exports and missing KPI source data remain separate API/policy gaps; staging and comprehensive UX acceptance remain pending.


### Shared account and notification follow-up (18 December)

C01–C04 now serialize sign-in/demo requests and disable recovery/credential controls while awaiting authentication. The login screen gives persistent session-expiry, password-change and sign-out messages. Confirmed password changes revoke sessions through the existing API; an unconfirmed response clears local credentials and directs the user to sign in again without automatically retrying or claiming success. A failed sign-out clears the local session while truthfully warning that server revocation is unconfirmed. Inbox state uses the current session/render generation, retains read/unread filter selection and distinguishes an empty filter from an empty inbox. Mark-all-read uses the existing account-scoped endpoint; it never changes rows optimistically and provides refresh/retry after failure. Local fixture tests 25/25 passed. The tenth Chromium scenario includes real order updates for two isolated farmers, private notification access across all roles, sign-in/recovery controls, filters, drill-down, read retry and credential/session outcomes at 360/390/768/1024 px. GitHub Actions run 50260894039 passed the local regression suite, disposable PostgreSQL integration and all ten real Chromium scenarios. Self-service recovery email, editable account settings, structured notification targets and low-stock notifications remain unavailable; no live Supabase or release acceptance is claimed.


### Supplier maintenance — first missing functional API (18 December)

S11 / FR-04 and AT-04 now support manager-scoped supplier edit, contact and lead-time changes, and non-destructive active/inactive status using `PATCH /api/v1/suppliers/{id}`. The editor captures the complete existing supplier values; stale records are rejected by the server and require current-record review. Creation and editing lock while pending; lost responses are reviewed against actual server records before further writes, never automatically repeated. Existing purchase orders keep their supplier ID and display its current name; deactivation excludes new PO drafts while existing drafts, approvals and receipts remain available. This behavior preserves references without inventing historical-name snapshots. Reloading an edit route restores read-only detail. JavaScript fixture tests 27/27 passed. GitHub Actions run 50270501341 passed local regression (37/37 executed, 12 opt-in skips), disposable PostgreSQL integration (1/1), and all 11 real Chromium scenarios, including the new supplier maintenance journey (job 155051355207). Multi-line and draft-edit POs, supplier documents/exports, true historical supplier-name snapshots, and full visual/accessibility acceptance remain separate gaps.


### Platform-admin store-scoped BI (18 December)

A05 / S21–S22 / FR-10 / AT-10: the Reports page uses real registered store records for an admin-only store selector, including inactive stores for historical reporting, and otherwise defaults to all stores. Scope labels are server-echo verified; missing/incorrect scope or stale responses do not replace a report. The date presets preserve store/category selection; section navigation and downloaded sales CSV use applied, not unsubmitted, filters. If the separate store list fails the report retains the verified ID without inventing a name; overview remains aggregate. Store manager scope is fixed by session, and staff/farmer have no BI access. The API's current active-listing inventory semantics remain unchanged even for inactive stores. JavaScript fixture cases 29/29 passed. GitHub Actions run 50299406874 passed regression (38/38 executed, 12 opt-in skips), disposable PostgreSQL integration (1/1), and all 11 real Chromium scenarios, including expanded two-store admin BI/CSV reconciliation (job 155149323214). Other report exports, SKU/date time-zone policy, movement/lot data, missing KPI source definitions, visual/accessibility acceptance and live staging remain pending.

### 2026-12-18 — S21/S22/A05 movement BI

FR-10 / AT-10: the Movements section exposes real posted entries, inbound/outbound quantities and signed net grouped by current listing category/unit and movement type; distinct units are never added together. UTC movement date/category and admin store filters apply to both the view and fresh CSV; inactive history is retained. Manager scope remains fixed; farmer/staff are denied. Empty data is distinguished from missing or malformed report data. Sales and movement exports share an in-flight lock and discard stale results. Local Node 31/31 and Python 39/39 executed (12 opt-in skips). GitHub Actions run 50309411223 (job 155183508085) passed local regression (39/39 executed, 12 opt-in skips), disposable PostgreSQL integration (1/1) and all 11 real Chromium scenarios, including expanded independent stock movement and scoped CSV reconciliation. Other KPI definitions, SKU filter, time-zone policy, other exports, visual acceptance and live staging remain pending.


### 2026-12-19 — S23/A04 full-history audit review

FR-09 / AT-09: the Audit screen is connected to read-only server-filtered history, not merely the previous latest-300-row result. Manager scope is fixed to the authenticated store; admins can narrow to a historical store or all stores and platform. Search (literal substring of actor/record/entity/action/reason), entity, action and inclusive UTC date filters apply on explicit submit; timestamps display PHT and applied filters are labeled. Newer/Older navigate bounded pages (50 rows) using exclusive ID cursors. Deep-linked event detail is fetched and authorized independently, including older records. Stale, malformed, denied and empty responses are distinguished; legacy adjustment review remains unchanged. Before/after snapshots, request IDs and audit retention are not supplied. GitHub Actions run 50364902925 (job 155376322984) passed 33/33 Node cases, local Python regression (40/40 executed, 12 opt-in skips), disposable PostgreSQL integration (1/1), and all 11 real Chromium scenarios, including historical audit pagination, filtering, detail and scope isolation.


### 2026-12-19 — Figma draft reference review (read-only)

The original [Figma draft](https://www.figma.com/design/KEdoITWqKDSY6W3j1Qpswj/AgriGrow-SCM---UI-Design) was accessible. The Screens page contains 12 top-level frames: Dashboard (2:26), Inventory Management (2:215), Purchase Orders (4:88), Customer Orders & Tracking (4:280), Reports & Analytics (4:459), Products (7:207), Suppliers (7:398), Delivery (7:573), Demand Forecast (7:748), Login (10:349), Landing Page (37:849), User Management (40:1130). The supplied 38:930 node is the landing page Benefits section, not a dashboard. Inspected the draft Dashboard, Login and Benefits design contexts, including their prototype navigation metadata. Operational draft frames are 1440×960 with a 260px sidebar and 56px top bar; Login is 1440×900 and Landing Page is 1440×2771. Draft uses Inter and a green palette (#2e7d32 primary, #1a2b1a dark text, #5b6b5b muted, #e2e8e2 borders). Prototype dashboard links point to the module frames and Login links to Dashboard; these must not replace authenticated role routing or conditional feature policy. The draft sample values are illustrative only. These 12 frames complement rather than supersede the written 39-reference role/state matrix. Next design acceptance: compare actual rendered authenticated screens with relevant draft frames, preserve written requirements and responsive/keyboard states, and explicitly track areas with no equivalent draft. No design edit or pixel-parity approval was made.


### 2026-12-19 — Shared workspace shell and breakpoint continuity (all roles / AT-15)

The light store/admin workspace sidebar and 260px desktop layout reference the inspected Dashboard draft (2:26); the scoped header uses a compact 56px minimum height, not a fixed height that clips long labels. At narrow widths the menu becomes the existing modal drawer; authorized store name/ID or Platform scope remains visible in the header even when the drawer is closed. The current route, authenticated role-specific navigation and real dashboard data remain unchanged; the farmer top/bottom navigation design remains separate.

Keyboard focus now transfers from a disappearing drawer trigger to the active desktop item, from a disappearing desktop sidebar control to the mobile trigger, and between the corresponding farmer menu items (without activating a new route). A resize always clears drawer modal/inert state. Focus elsewhere is not redirected; the handler checks the currently focused or previously connected navigation element and avoids moving focus while a native dialog is open. Selected buttons retain aria-current and receive a non-color border and bold label; light sidebar controls retain a 44px minimum height and visible focus styling.

Two additional real Chromium test scenarios verify all four roles, exact allowed navigation sets, persistent scope, focus/route continuity, drawer trap/escape and reset, 260px light sidebar geometry and document overflow at selected 360/390/768/851/1024/1440px widths. GitHub Actions run 50375929252 (job 155414731860) passed Node 33/33, Python 40/40 executed (14 opt-in skips), disposable PostgreSQL integration (1/1) and all 13 real Chromium scenarios, including both new role-navigation and breakpoint-focus journeys.
The new shell is a bounded adaptation of the existing design and written role-specific workflows, not a claim of exact Figma reconstruction. Login/landing illustration and per-screen asset matching, full screenshot comparison, real-device checks and comprehensive accessibility acceptance remain outstanding.


### 2026-12-19 — C01/C02 original sign-in visual assets and phone-first credential flow

The original draft Login frame (10:349; 1440×900) was inspected with design and interaction context. Its exact original SVG (54×54.01 native viewBox) and agricultural photograph (1280×720 JPEG returned by the export) were retrieved, checked and committed as local `static/agrigrow-logo.svg` and `static/agrigrow-login.jpg`. No screenshot-as-asset, remote temporary asset URL, script-containing SVG, or runtime external image request. The desktop form and green/photo brand panel split 720/720 at 1440px; photo cover crop/20% opacity, original 96px and 56px logo tiles, proportionate logo images and draft typography/palette are adapted to existing semantic HTML/CSS. Source files remain byte-identical to exported assets.

The functional baseline takes precedence over prototype-only navigation: email rather than sample username, all four authenticated roles rather than staff-only text, password visibility, password reset/help, inline pending/errors, and demo actions only when existing server configuration enables them. The same form-first document order and local brand tile are used for C02, which honestly shows no email can be sent. At narrow widths the decorative photo panel is omitted and credential controls remain above the fold at tested phone sizes. Sign-in failures re-mask the password and focus the error after controls are restored; 401 clears the rejected password while transient failure retains input without authenticating. Native form validation blocks invalid input before request; the existing authenticated /me identity check, single-flight request, role routes and server policy are unchanged.

Two real Chromium cases check 1440×900 split/assets, nonzero same-origin image sizes, photo geometry and logo tile centering, 390×844 and 360×640 visible primary controls/no overflow, keyboard order, recovery and email focus, invalid input not submitted, and 401/503 failure behavior without a session or workspace. GitHub Actions run 50385987613 (job 155451081310) passed Node 33/33, local Python 40/40 executed (16 opt-in skips), disposable PostgreSQL integration (1/1), and all 15 real Chromium scenarios, including original asset geometry and responsive sign-in/recovery and failed-credential focus.
The desktop draft is implemented for this screen with functional/responsive adaptations; full manual screenshot comparison, landing page, shared workspace logo adoption and per-screen Figma/accessibility acceptance remain separate tasks. Password reset email/token functionality remains unimplemented.
