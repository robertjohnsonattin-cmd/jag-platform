# Route map & build status (Phase 7)

> Split out of CLAUDE.md. **Grep/read this before answering "does feature X exist".**

## PHASE 7 — REACT FRONTEND (COMPLETE)

**App directory:** `jag-web/` (at repo root, alongside `jag-api/` and `jag-infra/`)
**Stack:** React 18 + TypeScript + Vite + TailwindCSS + React Query + Keycloak JS adapter
**Deployment:** Static files served by Caddy on VM — `/opt/jag/jag-web/dist`

### Build Order & Status

| Step | Scope | Status |
|---|---|---|
| 1 | Auth shell + sidebar layout (Keycloak SSO, protected routes, nav) | **DONE** |
| 2 | Finance dashboard (net worth, accounts, recent transactions) | **DONE** |
| 3 | GL / Ledger UI (chart of accounts, journal entries, trial balance) | **DONE** |
| 4 | Expenses (submission, approval workflow, receipt upload) | **DONE** |
| 5 | Properties (portfolio, leases, rent payments, maintenance, insurance, tax, inspections, units, documents, financials) | **DONE** |
| 6 | JABCO (payment certs, CRM pipeline integration) | **DONE** |
| 7 | IMS — Inventory & Assets (items, vehicles, movements, stock takes, depreciation, valuation, low stock) | **DONE** |
| 8 | CRM (contacts, pipeline, interactions) | **DONE** |
| 9 | Lifestyle (loyalty programmes, health tracker) | **DONE** |
| 10 | Finance Advanced: Insurance UI + Intercompany UI | **DONE** |
| 11 | JAG Entertainment (BAR + Members Club) | **DONE** |
| 12 | DragonBridge, remaining modules | **DONE** |

### UX / ease-of-entry pass (2026-10-21)

Full rationale, benchmark and next steps: **`docs/ux-review-2026-10.md`**. Frontend only — no API or schema changes.

| Piece | File | Notes |
|---|---|---|
| Module registry | `lib/modules.ts` | `MODULES` (path, nav label key, icon, group) drives sidebar, phone drawer **and** the Ctrl+K palette. `SECTIONS` = deep-linkable sub-tabs for the palette — only add pages that honour `?tab=` (Properties, Finance). **A new module needs a row here** as well as its `<Route>` in `App.tsx`. |
| App shell | `layout/AppShell.tsx` | Grouped icon sidebar (collapsible rail, ★ pin-to-top stored in localStorage `jag.nav.pins`), desktop top bar (search + gold **New** + bell), phone bottom tab bar (Home · Properties · **+** · Finance · Menu) + drawer. Wraps everything in `QuickActionsProvider`. |
| Quick actions | `components/quick/QuickActions.tsx`, `context.ts`, `types.ts` | Provider renders the sheets/palette; `useQuickActions()` (from `context.ts`) opens them from anywhere. `NEW_ITEMS` (in `types.ts`) is the "+ New" menu and the palette's Add section. Keys: `Ctrl/⌘+K` or `/` search, `E` expense, `R` rent, `N` new. `/…?quick=expense\|rent\|search` opens one (PWA shortcuts). |
| Quick Expense | `components/quick/QuickExpenseDialog.tsx` | Create → submit → approve-and-post in one press (Owner). GL debit remembered per entity+category, credit per entity+payment method (`jag.quick.gl.*`); first-time guesses shown expanded with a warning. **Distinct from** the full form in `pages/Expenses.tsx` (still needed to link insurance policies / properties / family members), reachable via "Full form" → `/expenses?new=1`. |
| Quick Rent | `components/quick/QuickRentDialog.tsx` | Records UPCOMING/REMINDER_SENT/LATE periods only. OCR-flagged and PARTIAL periods deep-link to `?tab=rent&focus=` — never confirmed blind. Sends the WhatsApp receipt (same endpoint as the Rent tab). |
| Command palette | `components/quick/CommandPalette.tsx` | Modules + sections + actions; recents in `jag.palette.recent`. |
| Today panel | `components/home/TodayPanel.tsx` | Top of Home: greeting, Expense/Rent/Find tiles, **Needs you** queue (OCR slips, LATE rent, PENDING WA approvals, P1/P2 OPEN tickets, SUBMITTED + DRAFT expenses, leases ≤60d, expiring insurance). Each source is optional; a failed query just adds no rows. |
| Bottom-sheet primitives | `components/quick/Sheet.tsx` | `Sheet` (bottom sheet on phone, centred card on desktop), `Chip`, `FieldLabel`, `inputCls`. |
| Prefs + local date | `lib/prefs.ts` | `getPref/setPref` (try/catch-wrapped localStorage, `jag.` prefix — UI conveniences only, never business data), `byUsage/bumpUsage`, `localISODate()`. |
| Lazy pages | `App.tsx` + `lib/lazyPage.ts` | Every page except Dashboard is a lazy chunk (first-load JS 2.7 MB → 643 KB). `lazyPage` reloads once if a chunk 404s after a deploy. |
| PWA manifest | `public/manifest.webmanifest` + `index.html` | Installable to the Android home screen, standalone, long-press shortcuts. No service worker (deliberate — no offline caching of authed data). |
| Finance deep links | `pages/Finance.tsx` | `?tab=<id>` now honoured (was local state only). Properties and Finance tab clicks write `?tab=` (replace) so a repeat deep link to the same tab still changes the URL. |

**Naming collisions:** "Quick Expense" ≠ the mobile app's expense form (`jag-mobile/app/expense-form.tsx`) ≠ the full Expenses form. "Today"/"Needs you" ≠ the notification bell (bell = event history; Today = current state, derived on every load). "Rent" quick entry ≠ the Rent tab (narrower by design, see above).

### Paper Inbox — scan now, file later (2026-11-30, NOT deployed)

| Piece | File | Notes |
|---|---|---|
| API | `jag-api/src/routes/finance/paper-inbox.ts` (`/finance/paper-inbox`) + `lib/paper-inbox.ts` | `POST /` one scan (multipart `file`, PDF/JPEG/PNG/WebP/HEIC ≤20 MB; `source`, `suggested_entity_id`) → sha256 dedupe (returns `duplicate: true`, no reader call) → `extractReceipt()` → MinIO `jag-receipts` key `owners/<id>/paper-inbox/<sha16>/…` → row NEW. `GET /?status=NEW\|FILED\|ARCHIVED` (+ counts; NEW oldest first). `GET /:id/file` (stream — use `AuthedImg`/`api.objectUrl`). `PATCH /:id` (ARCHIVED / back to NEW / note / entity). `POST /:id/reread`. `POST /:id/link-expense` (sets `fin_expenses.receipt_*` to the same object only if empty, marks FILED; replay-safe). `DELETE /:id` (409 while it is a live expense's receipt). Table `fin_paper_inbox`, jag_family **041**. Posts nothing to the GL. |
| Reader | `lib/receipt-ocr.ts` | Now also accepts `application/pdf` (Gemini inline). `/expenses/scan-receipt` still image-only via its own multer filter. |
| Web tab | `jag-web/src/components/finance/PaperInboxPanel.tsx` (Finance → Banking → **Paper Inbox**, `?tab=paper-inbox`; Ctrl+K "scan receipts bills paper") + `api/paperInbox.ts` | Multi-file / drag-drop / phone camera upload, two at a time, images shrunk first; lists To file / Filed / Not expenses; **File** opens Quick Expense pre-filled; "File them one by one" + **Next paper** works the pile in order. |
| Quick Expense, paper mode | `components/quick/QuickExpenseDialog.tsx` props `paper`, `onNext` | Pre-fills from the stored read; shows the scan instead of camera buttons; after create → `link-expense` (before submit/approve, so a posting failure still leaves the paper filed); no second upload. Without `paper` it behaves exactly as before. |
| Home | `components/home/TodayPanel.tsx` | "N scanned paper(s) waiting to be filed" in **Needs you**. |
| PC watcher | `scripts/paper-inbox/` | See `docs/ops-scripts.md` → "Paper Inbox watcher". |

**Naming collisions:** "Paper Inbox" ≠ the WhatsApp **Inbox** (Properties) ≠ Finance → **Documents** (`fin_document_jobs`, loan/investment/insurance statements) ≠ DocVault ≠ the rent-slip OCR. "Archived" here = "not an expense, kept", unrelated to the statement watcher's `Archive\` folder.

### Bank rules · receipt scan · morning WhatsApp brief (2026-10-21)

| Piece | File | Notes |
|---|---|---|
| Bank rules API | `jag-api/src/routes/finance/bank-rules.ts` (`/finance/bank-rules`) | CRUD + `POST /preview` (count + 5 samples a draft would catch) + `POST /apply` (all active rules over all UNCLASSIFIED). Table `fin_bank_rules`, jag_family **040**. |
| Bank rules engine | `jag-api/src/lib/bank-rules.ts` | `ruleMatches`/`pickRule` (case-insensitive *contains* on merchant+description; `%`/`_` literal; priority → longest pattern → oldest) and `applyBankRules(client, {transactionIds?, ruleId?})`. **Only ever touches `category IS NULL OR 'UNCLASSIFIED'`** and resolves the matching `fin_pending_review_queue` row. Must run inside owner RLS. |
| Rules on import | `routes/finance/bank-statements.ts` `POST /import` (Path 2) + `batch/bank-statement-batch.ts` (Path 1) | Applied to the just-inserted ids; non-fatal. `/import` response gains `auto_categorised`. |
| Rules UI | `jag-web/src/components/finance/BankRulesPanel.tsx` (Finance → Banking → **Rules**, `?tab=bank-rules`) + `TransactionsPanel.tsx` review modal ("Always file bank lines containing this…") + `lib/bankRules.ts` | Live preview while typing; "Also file these N now". **Not** the AI `suggested_category` — a rule is deterministic. |
| Receipt scan API | `routes/finance/expenses.ts` `POST /expenses/scan-receipt` + `lib/receipt-ocr.ts` | Gemini (`GEMINI_MODEL`) reads total/date/vendor/category/payment hint/fuel litres. **Stores nothing.** Distinct from `lib/rent-payment-ocr.ts` (tenant WhatsApp slips). |
| Receipt scan UI | `components/quick/QuickExpenseDialog.tsx` + `lib/imageCompress.ts` | Camera / gallery → shrunk on the phone to ≤1600px JPEG (~150–300 KB from 3–12 MB) → scan → pre-fill → on Save, attached via the existing `POST /expenses/:id/receipt` (MinIO `BUCKET_RECEIPTS`). Abandoned scans leave nothing behind. |
| Morning brief API | `jag-api/src/routes/daily-brief.ts` (`GET /daily-brief`, `POST /daily-brief/send`, owner-only) + `lib/owner-brief.ts` | Counts the same items as the web **Needs you** panel; sends template `jag_owner_daily_brief` to `JAG_OWNER_PHONE`, falling back to free text (only delivered inside Meta's 24h window). Quiet days send nothing unless `force`. Counts only — no tenant names leave for Meta. |
| Morning brief cron | `jag-infra/scripts/daily-brief.sh` (11:00 UTC / 07:00 TT) + one-time `create-daily-brief-template.sh` | See `docs/ops-scripts.md`. |

**Naming collisions:** "Rules" tab ≠ Properties WhatsApp *Approvals*; "receipt" here = an expense receipt photo, ≠ the rent **receipts** sent to tenants (`jag_rent_receipt_full_v2`) and ≠ deposit receipts. "Daily brief" ≠ the `/morning` Claude skill and ≠ the notification bell's daily digest tier.

### Frontend gap-audit pages (session 26 — backend existed, UI was missing)

| Page / feature | File | Notes |
|---|---|---|
| Accountant Export | `pages/Export.tsx` (nav `/export`) | 7 read-only views (trial balance, GL, expenses, insurance, premiums, claims, intercompany) + per-view CSV (`lib/csv.ts`, RFC-4180 + BOM) |
| Succession (estate) | `pages/Succession.tsx` (nav `/succession`) | Register over `fam_succession_documents`; upload/edit/download; needs `GET /succession/documents/:id` (added) for storage_path |
| Family Registry | `pages/Family.tsx` (nav `/family`) + `api/family.ts` | Card grid over `fam_family_members` (relationship, age, 🛡 emergency-designate, 🔑 platform-access, birthday); add/edit; no DELETE (backend has none). **DocVault linkage:** "📄 N" doc count per card + Documents section in member modal (download via `api.download`) |
| DocVault ↔ Family link | `pages/DocVault.tsx` + `routes/docvault/index.ts` `PATCH /files/:id` | Tag a document to a person: "Belongs to" picker on upload, assign/reassign `<select>` on detail panel, family-member filter in filter bar (backend already filtered/returned `family_member_id`; PATCH added so existing docs can be re-tagged + audit_log) |
| Lifestyle ↔ Family link | `pages/Lifestyle.tsx` + `routes/lifestyle/index.ts` | Tag loyalty programmes + health metrics to a person. Loyalty PATCH extended to set `family_member_id` (nullable to clear → reassignable); tracker is append-only (assign-on-create). "Belongs to" picker on all 3 modals; member filter + assignee shown in both Lifestyle tabs. Family card shows "✈ N"; member modal has Loyalty programmes + Health metrics sections (`pages/Family.tsx`, tracker lazily fetched per member) |
| Ownership cap table (succession) | `pages/Ownership.tsx` + `routes/family/ownership.ts` + migration 017 + net-worth guard | Beneficial-ownership of entities + assets with % shares; By Entity / By Person; per-person estate rollup (entity % × net worth + direct assets). Family modal Estate section. See "Beneficial-ownership cap table" rule above |
| Notification bell | `components/NotificationBell.tsx` + `api/notifications.ts` | Badge (60s poll) + dropdown, mark-read / mark-all-read; mounted in AppShell desktop + mobile |
| Pending-review → Transactions | `components/finance/TransactionsPanel.tsx` | AI `suggested_category`/`confidence` surfaced in review modal; orphaned `fin_pending_review_queue` row closed on PATCH |
| IMS photo 401 fix | `components/AuthedImg.tsx` + `api/client.ts` `objectUrl()` | Auth-gated streaming `<img>` now Bearer-fetched → blob (see implementation rule above) |

### Properties navigation restructure — Phase 3 (session 52, 2026-07-28)

Properties restructure **Phase 3**. Six groups instead of five, and two flat cross-property
views that had no home before. Old ids stay valid — see the alias table below.

| Group | Tabs (in order) |
|---|---|
| Portfolio | Properties · **Units** (new) · Acquisitions (moved out of Leasing) |
| Leasing | Enquiries · Viewings · Applications · **Leases** (new) · Handover (moved in) · Renewals |
| Tenants | Tenant 360 · Doc Expiry |
| Money | Rent · Deposits · Reconciliation |
| Maintenance | Tickets · Scheduled · Contractors |
| Inbox | WhatsApp · Approvals |

| Piece | File | Notes |
|---|---|---|
| Flat unit list | `components/properties/UnitsPanel.tsx` | All units across every property in one screen — its reason to exist is the listing backlog (25 units, most still missing photos/description/rent, previously only visible property-by-property). Filters: property, listing status, "needs listing content only". Reuses `ManageListingModal`, now **exported** from `PropertiesPanel.tsx`, rather than duplicating ~250 lines of listing form; callers outside that file pass the row's own `property_id` and invalidate their own query key in `onChanged` |
| Listing-readiness scoring | `components/properties/UnitsPanel.tsx` → `readiness()` | Scores **photos / description / rent only**. Utilities are deliberately excluded: `wasa_included`, `electricity_included`, `internet_included` all default to `FALSE` in migration 022, so "not included" and "nobody has filled this in" are the same value in the DB. Scoring them would state a guess as a fact — same rule as `UNKNOWN` vs `PENDING` in the Tenant 360 timeline |
| Flat lease list | `components/properties/LeasesPanel.tsx` | Consumes the `GET /properties/leases` that Phase 1a un-shadowed. Read-only portfolio view with property + status filters and a 60-day expiry flag; creating/editing a lease still happens under its property |
| Flat units route | `routes/properties/units-list.ts` → `unitsListRouter` | `GET /properties/units`, mounted in `index.ts` **above** `propRoutes`. Same columns as `GET /:propertyId/units` plus `property_id` / `property_name` / `property_city` / `photo_count` / `lease_end_date`. Distinct from `routes/properties/units.ts` (`unitsRouter`), which is the nested per-property unit CRUD — two routers, two files, similar names |
| Legacy tab aliases | `pages/Properties.tsx` → `LEGACY_TAB_IDS` + `resolveTab()` | Tab ids are a public contract (notification bell, WhatsApp deep links, bookmarks). `?tab=pipeline` → `acquisitions`. Applied at mount **and** in the `?tab=` `useEffect`, so both paths honour the alias |

**Route-shadowing hazard, third instance:** `GET /properties/units` is a single path segment, so
`GET /:id` inside `properties.ts` captures it, fails its UUID parse and returns `422` — exactly how
`GET /properties/leases` stayed dead for six sessions. It is mounted from `index.ts` ahead of
`propRoutes`. Mounting `/units` there is safe alongside the existing `POST /units/alert-stale` and
`/units/:id` (listing) routes further down: `unitsListRouter` declares only `GET '/'`, so everything
else falls through.

**Deviation from the approved plan:** the plan retired the Doc Expiry tab in favour of a Phase 5
landing card. Phase 5 is explicitly droppable, so retiring the tab now would make a working,
deployed portfolio-wide view unreachable. It sits under Tenants (every row it shows is a tenant
document) until that card actually exists.

**Naming collision:** "Units" is now a top-level Properties tab (all units, cross-property), a
sub-tab inside each property's detail pane (that property's units), and unrelated to Inventory's
stock units. "Leases" is likewise both a top-level tab and a property-detail sub-tab.

### Generate Rent Schedule button — Properties → Portfolio → *property* → Leases (session 52, 2026-07-28)

| Piece | File | Notes |
|---|---|---|
| Generate / top-up rent schedule | `components/properties/PropertiesPanel.tsx` → lease action row | First and only UI caller of `tenancyApi.generateRentSchedule()` → `POST /properties/rent-schedule/generate`. Sits beside **Send for Signature** on each lease row in the property-detail **Leases** sub-tab. Idempotent (`ON CONFLICT (lease_id, period_year, period_month) DO NOTHING`), so pressing it again fills gaps instead of duplicating |
| Per-lease period count | same file → `lease-schedule-counts` query | One `GET /properties/rent-schedule?lease_id=` per lease of that property, batched inside a single query key. `GET /rent-schedule` has **no property filter**, which is why it is N requests; lease counts per property are small. The button is **disabled while the count is undefined** — falling back to 0 would offer "Generate" for a lease that already has a schedule |

The button is **amber when the count is 0** and a plain `🗓 {n} periods` badge otherwise. A lease
with no rent schedule produces no WhatsApp reminders, no arrears, and nothing on the dashboard, and
until this button existed there was **no way to create one from the UI at all** — the endpoint's
only other caller is `renewals.ts`, which generates on renewal. `LeasesPanel` (the flat
cross-property list) stays read-only by design; this action lives with the other lease actions.

### Tenant 360 — Properties → Tenants (session 51, 2026-07-28)

Properties restructure **Phase 2**. Replaced the tenants table (whose last column carried ten
buttons, eight of which opened a near-identical modal) with a master-detail pane on the same
pattern as `PropertiesPanel`.

| Piece | File | Notes |
|---|---|---|
| Tenant list + detail shell | `components/properties/TenantsPanel.tsx` | Master-detail: list is a `w-72` sidebar on md+, full-width on mobile until a tenant is picked, then the detail pane takes over with a `← Back` button. Retains only `AddTenantModal` / `EditTenantModal` / `ConfirmDeleteModal`; creating a tenant now selects it. ~1130 → ~330 lines |
| Detail pane | `components/properties/TenantDetail.tsx` | Six tabs — **Overview · Tenancy · Money · Maintenance · Documents · Messages**. Every section keeps the `tenant_id`-filtered query it already had, gated with `enabled: tab === '…'`; the five the timeline reads are also enabled on Overview. Exports `tenantDisplayName()` and `waNumber()` |
| Section loading/error/empty state | `components/properties/TenantSectionState.tsx` | **Session 50, registered 2026-07-28 (was missed).** Shared component for every per-tenant record section. Renders loading, request-failed and genuinely-empty as three *different* things — a failed request shows the error and says it is a fault, an empty section says why it is empty. Collapsing these three into one message is what hid the dead `GET /leases` route for six sessions. Reuse it for any new tenant section |
| Lifecycle timeline | `components/properties/TenantTimeline.tsx` | Enquiry → Viewing → Application → Approved → Deposit → Lease → Handover, **derived, never stored** — this state was previously stated nowhere in the app. Exports `deriveLifecycle()` (pure, unit-testable) + a `Translate` type. `UNKNOWN` is deliberately distinct from `PENDING`: with no phone on file we cannot know whether someone enquired, and saying "not yet" would be a guess stated as fact |
| Deep links | `pages/Properties.tsx` | `?tab=` is now followed via `useEffect`, not only read at mount — `useState` reads its initial value once, so every cross-reference link out of Tenant 360 changed the URL and nothing else. Also fixes the notification bell when Properties is already open. Panels that accept `focusId` (applications, maintenance) get it; the rest just land on the right tab |

**Naming collision:** "Maintenance" is a tab *inside* Tenant 360 (that tenant's reactive tickets),
a top-level Properties tab (all tickets), a separate Properties **Scheduled** Maintenance tab
(preventive), and an Inventory/VMS PM schedule. Four different things.

### Mobile density / navigation cleanup (session 46, 2026-07-24)
Robert flagged Properties (most-fleshed-out module) as hard to use on mobile. Fixed platform-wide, not just Properties — see the three new bullets under "Mobile responsive patterns" above for the reusable rules (`min-w-0` on master-detail list panes, `overflow-x-auto` on tab bars, grouped tabs over ~6 items). Concretely: grouped nav on Properties (17→5 sections), Finance (11→3), HR (9→4); wrapped 21 bare `<table>`s in `overflow-x-auto` (Purchasing, NLCB, JournalEntries, DragonBridge, Inventory); added `overflow-x-auto` to 14 previously-unwrapped tab bars; fixed the `min-w-0` gap on 12 master-detail screens (this was the real bug — Inventory's Items filter row was silently clipped off-screen with no scrollbar, not just "cramped"). Deployed via `./deploy.sh --frontend-only` (commit `9f691a9`). **Note:** `deploy.sh`'s git-snapshot step does `git add -A`, so an unrelated frontend-only deploy can sweep up any stray untracked files sitting in the repo at deploy time — worth a `git status` glance before deploying if you know there's WIP lying around.

### Phase 7 Backend Additions (done during frontend build)

| Addition | File | Notes |
|---|---|---|
| IMS suppliers | `routes/ims/suppliers.ts` | Supplier CRUD |
| IMS stock takes | `routes/ims/stocktakes.ts` | Full stock take lifecycle |
| IMS depreciation | `routes/ims/depreciation.ts` | Straight-line + declining balance |
| IMS vehicle overhaul | `routes/ims/vehicles.ts` | `owner_entity` (flexible), service tracking, STD-13 dual-write |
| VMS maintenance | `routes/ims/vms-maintenance.ts` | Work orders + work order items CRUD; PM schedules (DAYS/KM/HOURS) with mark-done; status machine OPEN→IN_PROGRESS→COMPLETE; mounts under `/vehicles/:id` |
| VMS fuel & costs | `routes/ims/vms-costs.ts` | Fuel logs (litres × price → total_cost_ttd); operating costs (TOLL/PARKING etc.); TCO aggregate (`GET /tco` — maintenance + fuel + operating + depreciation) |
| VMS compliance | `routes/ims/vms-compliance.ts` | Compliance docs vault (MOT/ROADWORTHY/FIRE_EXTINGUISHER etc.); is_expired/is_expiring_soon computed fields; presigned upload/download via MinIO |
| VMS disposal + GL | `routes/ims/vms-disposal.ts` | `GET /vehicles/:id/disposal`; `POST /vehicles/:id/dispose` — marks vehicle DISPOSED, snapshots TCO, posts Dr/Cr GL entry to `jag_family` non-blocking; SALE/WRITE_OFF/TRANSFER types; `vms_disposals` table with `journal_entry_id` writeback |
| Asset disposal | `routes/ims/items.ts` | `POST /ims/items/:id/dispose` — validates `is_asset=true` AND not a vehicle; sets `is_active=false`, writes disposal columns, inserts stock movement; non-blocking `postItemDisposalGlEntry()` to jag_family if GL accounts provided; `disposal_gl_entry_id` writeback; `DisposeItemSchema` Zod validation |
| GL account creation | `routes/finance/gl.ts` | `POST /finance/gl/accounts` already existed; `glApi.createAccount()` added to frontend `api/gl.ts`; `+ Add Account` button + `AddAccountModal` added to `ChartOfAccounts.tsx` |
| GL new entry | `components/ledger/JournalEntries.tsx` | `+ New Entry` button + `NewEntryModal` — entity/date/description/reference, dynamic line items (account picker per entity, Dr/Cr toggle, amount), running balance indicator, saves as DRAFT; `glApi.createEntry()` added to `api/gl.ts` |
| Finance credit cards | `routes/finance/credit-cards.ts` | `fin_credit_cards` CRUD; GET/POST/PATCH/DELETE; `is_active` soft-delete; used by mobile expense form card picker |
| IMS locations POST | `routes/ims/items.ts` | `POST /ims/locations` added |
| Properties insurance | ~~`routes/properties/insurance.ts`~~ — **REMOVED session 28**; property insurance now stored in `fin_insurance_policies` (jag_family) with `insured_asset_ref = property.id`; Properties panel Insurance tab queries Finance Insurance API filtered by `insured_asset_ref` | Consolidated into fin_insurance_policies |
| Properties tax | `routes/properties/property-tax.ts` | Tax records + pay |
| Properties inspections | `routes/properties/inspections.ts` | Inspection log |
| Properties units | `routes/properties/units.ts` | Unit CRUD |
| Properties utility accounts | `routes/properties/utility-accounts.ts` | Account tracking |
| Properties documents | `routes/properties/documents.ts` | MinIO-backed doc store |
| Properties PATCH | `routes/properties/properties.ts` | `PATCH /:id` — edit name/address/valuation |
| Net-worth physical assets | `routes/finance/net-worth.ts` | Cross-DB: IMS items+vehicles + property valuations feed into snapshot |
| File routes | `routes/files/` | MinIO presigned URL helpers |
| Finance GL | `routes/finance/gl.ts` | Chart of accounts + journal entries |
| Finance Expenses | `routes/finance/expenses.ts` | Expense submission + approval workflow |
| Finance Intercompany | `routes/finance/intercompany.ts` | Intercompany charges + eliminations |
| Finance Insurance | `routes/finance/insurance.ts` | Insurance policies + premiums + claims |
| Finance Export | `routes/finance/export.ts` | Read-only accountant export views |
| Finance Reports | `routes/finance/reports.ts` | P&L, balance sheet, cash flow |
| DragonBridge routes | `routes/dragonbridge/` | clients, orders, quotes, shipments, products, pricing-tiers, suppliers, reconciliations, config |
| Entertainment routes | `routes/entertainment/` | supplier-invoices, utilities, reports |
| Club routes | `routes/club/` | members, memberships, tiers, events, credits, chip-float, visitor-log |
| NLCB routes | `routes/nlcb/` | sessions, settlements, games, scratch-games, scratch-consignments, scratch-session, scratch-pack-purchases, billers, expenses, config |
| DocVault routes | `routes/docvault/` | Document management |
| Succession routes | `routes/succession/` | Succession planning |
| Family routes | `routes/family/` | Family module |
| Finance bank statements | `routes/finance/bank-statements.ts` | Upload, queue, list, delete jobs; MinIO storage; `fin_bank_statement_jobs` table; `POST /import` for Path 2 local script |
| Finance credit/debit cards | `routes/finance/credit-cards.ts` | Card CRUD for mobile expense form; `fin_credit_cards` table; used by mobile for card picker on CREDIT_CARD/DEBIT_CARD payment methods |
| Finance document jobs | `routes/finance/document-jobs.ts` | Path 1 cloud upload → REVIEW → approve; writes to loans/investments/insurance on approve; auto-deletes MinIO object |
| Finance /import endpoints | `bank-statements.ts`, `loans.ts`, `investments.ts`, `insurance.ts` | Path 2 direct JSON import from local script; all require `idempotency_key` |
| Finance investment valuations | `routes/finance/investments.ts` | `GET /:id/valuations` — history sorted desc by as_of_date; `POST /:id/valuations` — manual historical backfill; auto-insert valuation row on every PATCH to `fin_investments` (same `withOwnerRLS` callback); table `fin_investment_valuations` (migration 009 jag_family) |
| Finance loan balance history | `routes/finance/loans.ts` | `GET /:id/history`; `POST /:id/history` (manual backfill); auto-insert into `fin_loan_balance_history` on every PATCH; table (migration 010 jag_family) |
| Finance insurance policy history | `routes/finance/insurance.ts` | `GET /policies/:id/history`; `POST /policies/:id/history` (manual backfill); auto-insert into `fin_insurance_policy_history` on every PATCH; table (migration 011 jag_family) |
| Property valuation history | `routes/properties/properties.ts` | `GET /:id/valuation-history`; `POST /:id/valuation-history` (manual backfill); auto-insert into `prop_valuation_history` only when `current_valuation` is in PATCH body; table (migration 012 jag_properties) |
| Internal MinIO audit webhook | `routes/internal/minio-audit.ts` | Receives MinIO `audit_webhook:loki` POSTs; validates `Bearer $MINIO_AUDIT_TOKEN`; logs to Loki via structured logger; mounted at `/internal/minio-audit` (no Keycloak, Docker-network-only) |
| Properties vendor invoices | `routes/properties/vendor-invoices.ts` | **Registered 2026-07-28 — existed since well before, undocumented.** `prop_vendor_invoices` CRUD + approve; `prop_vendor_invoice_allocations` splits one invoice across units (migration 058); `linked_expense_id` bridges to a Finance expense (060); `settlement_journal_entry_id` writes back the GL entry on settlement (061). Mounted at `/:propertyId/vendor-invoices`. **Frontend surface:** only property detail → Invoices tab in `PropertiesPanel.tsx` — there is no top-level Invoices tab. Not to be confused with JABCO's payment certificates or DragonBridge invoices |
| Tenancy leases (flat list) | `routes/properties/leases.ts` | **Session 50 (2026-07-28)** — `GET /properties/leases` with optional `tenant_id`/`property_id`/`unit_id`/`status`. Was previously declared inside `properties.ts` *after* `GET /:id`, so Express matched `/:id` first and every call 422'd — the tenant Leases modal had never worked, it just rendered its empty state. **Rule: a flat `/properties/x` route must be mounted from `index.ts` ahead of `propRoutes`, never declared in `properties.ts` below `GET /:id`.** Tenant columns match `GET /:propertyId/leases` exactly so both feed the same frontend `Lease` type |
| Properties units (flat list) | `routes/properties/units-list.ts` | **Session 52 (2026-07-28)** — `GET /properties/units` with optional `property_id`/`listing_status`/`is_rented`. Same columns as the nested `GET /:propertyId/units` plus `property_id`, `property_name`, `property_city`, `photo_count` and `lease_end_date`. Mounted from `index.ts` ahead of `propRoutes` (single-segment path → would otherwise be captured by `GET /:id` and 422, same bug as `/leases`). **Distinct from `routes/properties/units.ts` (`unitsRouter`)**, which is the nested per-property unit CRUD — two files, two routers, near-identical names. Declares only `GET '/'`, so `POST /units/alert-stale` and `/units/:id/*` (listing router) still reach their handlers |
| Tenancy enquiries | `routes/properties/enquiries.ts` | Prospect enquiry CRUD + WhatsApp reply; stage lifecycle. **Session 51 (2026-07-28):** `GET /properties/enquiries` gained a `phone` filter and a `latest_viewing_at` column. An enquiry predates the tenant record and carries **no `tenant_id`** — the prospect's phone is the only link — so Tenant 360's lifecycle timeline reaches Enquiry/Viewing through it. Matching is on the **last 7 digits** of `prospect_phone` (`right(regexp_replace(…,'\D','','g'),7)`), because numbers are stored however they were typed: real rows include both `18682912786` and `251-6802`. A `phone` shorter than 7 digits matches nothing rather than everything. **Session 2026-08-03:** `POST /properties/enquiries` now looks up an open enquiry by the same last-7 key first and **merges** the new input into it (COALESCE name/email/unit/property/message/notes), returning `merged: true`, instead of blind-inserting a duplicate that would split a prospect's thread across two enquiries. Same-key reuse also added to `whatsapp-webhook.ts` (NEW_LEAD) and `viewings.ts` (public screening, same unit + key). Preventative only — existing duplicate rows are not auto-merged. **Manual merge of already-split records:** `POST /properties/enquiries/merge` (`mergeEnquiriesTx`, exported) takes `{ keeper_id, merge_ids }`, guards that all share the same last-7 phone key AND the same unit (all-NULL equal), repoints every child (`prop_whatsapp_messages`, `prop_contact_log`, `prop_viewings`, `prop_applications`) to the keeper, fills blank keeper fields from the dupes, and keeps the dupes marked `stage='MERGED'` with `merged_into_id` — never deletes. Requires migration `066` (adds `merged_into_id` + `MERGED` stage). UI: **Merge duplicates** button in `PropertiesEnquiriesPanel.tsx` groups non-MERGED enquiries by phone key, lets Robert pick a keeper + which to merge. **Not the same as** the merge-on-POST above or the WA inbox thread grouping (`wa-inbox.ts`) |
| Tenancy viewings | `routes/properties/viewings.ts` | Viewing scheduling, Google Calendar events, status PATCH; `/send-reminders` + `/send-post-viewing-links` batch; public booking router (`/public/book/:slug`). **2026-11-24:** `POST /properties/viewings` (`logViewingTx`, exported) logs a viewing the owner did off-platform — saved `COMPLETED` with all four automated-message timestamps pre-stamped so the reminder crons and `send-post-viewing-links` never message the prospect; advances the enquiry to `VIEWED` only from `NEW_LEAD`/`VIEWING_SCHEDULED`; fills the enquiry's `unit_id` if blank. No calendar event is created |
| Tenancy applications | `routes/properties/applications.ts` | Application CRUD + decide (APPROVE/REJECT) + generate tenancy agreement PDF + **static PDF form** (`GET /form.pdf`, public, no auth) for prospects without WhatsApp. **2026-11-24:** owner-entered `POST /` (`createApplicationTx`, exported) now accepts the migration-047 Enter Once fields + emergency contact 2 (address, occupation, occupants, etc. — previously only the public `/apply` path could set them, so a hand-keyed applicant reached `create-tenant` and the lease PDF with none of it) and advances a linked enquiry to `APPLICATION_RECEIVED`. `/decide` takes `notify_applicant` (default true; false skips the `jag_enq_approved`/`jag_enq_declined` WhatsApp) and now moves the linked enquiry to `APPROVED`/`REJECTED`. Upload doc types gained `bank_statement` + `other` |
| Off-platform intake UI | `components/properties/ManualIntakeActions.tsx` | **2026-11-24.** Rendered in the Leasing → Enquiries detail pane: **Log viewing** and **Enter application** for a prospect Robert dealt with by phone / personal WhatsApp / in person. Before this, the only ways to create a viewing or application were the public booking and `/apply` links — such a prospect stalled at "enquiry". Neither action messages the prospect. Applications decide dialog gained a "Send WhatsApp to applicant" checkbox (`PropertiesApplicationsPanel.tsx`). Enquiry `GET /:id` now returns `completed_viewing_at` and falls back to the unit's property name. Not to be confused with the public booking/apply flows above |
| Application form PDF | `src/lib/application-form-pdf.ts` | **Session 53 (2026-07-28)** — generates a downloadable static PDF rental application form. Printable layout with all fields matching the online form. Published at `GET /properties/applications/form.pdf` (public, no auth). Download links added to PropertiesViewingsPanel and PublicApply page for prospects without WhatsApp access |
| Tenancy deposits | `routes/properties/deposits.ts` | Deposit CRUD + receipt PDF + refund workflow. **2026-11-25:** POST is idempotent (a replayed `idempotency_key` returns the deposit on file, with no second receipt). Receipt recipient comes from `lib/tenant-lookup.ts`. The WhatsApp lookup after the insert or reconcile can no longer turn a saved write into an error. The receipt HTML escapes every value (`lib/html.ts`) |
| Tenancy rent schedule | `routes/properties/rent-schedule.ts` | Schedule CRUD + record payment + `/send-reminders` batch. **2026-11-25:** the D-5 reminder (`d5ReminderCandidates`) goes once, exactly 5 days out; it used to be daily until paid. Receipt numbers come from `nextDocNumber`. `generateRentScheduleTx(client, …)` is the in-transaction variant (used by lease edit). A lease with no end date gets a rolling 12 months of periods; it used to get 0. **Smaller §2 items (same day):** `recordRentPayment` locks the month. The same payment sent again is a replay (200, `replayed: true`, no second receipt). A different payment on a PAID month is 409 `ALREADY_PAID`, and a WAIVED month is 409 `PERIOD_WAIVED`. `markLatePeriods()` sets LATE for every unpaid month past due, run first by `/send-missed-d1` and `/queue-arrears-escalation`; LATE used to be set only by a successful D+1 send. `arrearsEscalationCandidates()` uses a 7-day catch-up window, raises each escalation once (a DISMISSED one counts), and skips months with a slip awaiting review. The receipt HTML escapes every value |
| Tenancy handover | `routes/properties/handover.ts` | ENTRY/EXIT checklist CRUD + sign-off endpoints |
| Tenancy maintenance | `routes/properties/maintenance-tickets.ts` | P1–P4 tickets + ticket updates + `/check-sla` batch; contractors CRUD |
| Tenancy renewals | `routes/properties/renewals.ts` | Renewal notices + tenant response + process-renew/vacate; `/send-notices` D-60/D-30/D-14 batch |
| Preventive/scheduled maintenance | `routes/properties/scheduled-maintenance.ts` | **Distinct from `prop_maintenance_tickets`** (reactive/tenant-reported). Recurring planned-upkeep tasks (e.g. "service the AC every 3 months") — CRUD + `POST /:id/complete` which logs to `prop_scheduled_maintenance_log` and auto-advances `next_due_date` by `frequency` (WEEKLY/MONTHLY/QUARTERLY/BIANNUAL/ANNUAL/ONE_TIME). Migration `057_scheduled_maintenance.sql` (jag_properties). Frontend: `PropertiesScheduledMaintenancePanel.tsx`, Properties page `sched_maintenance` tab. Real schedule data loaded via `scripts/load-pm-schedule-api.js` (reads a JSON export from Robert's Google Drive, idempotent, bearer-token auth). Deployed 2026-07-21, NaN-days display bug fixed same window (`d35a617`), data loaded 2026-07-23. |
| Tenancy WhatsApp | `routes/properties/whatsapp-send.ts` | Outbound template send; `routes/internal/whatsapp-webhook.ts` inbound webhook (Meta verify + message store) |
| Tenancy listing | `routes/properties/listing.ts` | Unit listing CRUD + Gemini AI rent suggestion + SMS broadcast + photo upload/confirm/list/delete + listing-info PATCH; `triggerAutoListing()` exported and called by handover.ts on EXIT completion |
| Public rental application | `routes/properties/public-apply.ts` | `publicApplyRouter` at `/api/v1/public/apply` (session 40) — `GET /:token` resolve enquiry+prefill, `POST /:token/upload-url` presigned doc upload, `POST /:token` submit to `prop_applications`+`prop_application_documents`, burns token, bell notification. Token generated by `viewings.ts` send-post-viewing-links (30-day validity, migration 045). Frontend `pages/PublicApply.tsx`, public route (bypasses Keycloak like `/book`) |
| Wet-sign lease upload | `routes/properties/properties.ts` | `POST /:propertyId/leases/:leaseId/upload-signed` (multer+MinIO, marks lease SIGNED) + `GET /:propertyId/leases/:leaseId/signed-pdf` (session 40) — paper workflow for tenants without e-signature: download agreement PDF → print → wet-sign → scan → upload |
| Lease edit / end + delete guard (2026-11-25) | `routes/properties/lease-changes.ts` (`deleteLeaseTx`, `updateLeaseTx`, `endLeaseTx`), routes in `properties.ts` | **`DELETE /:propertyId/leases/:leaseId`** is refused (409 `LEASE_HAS_HISTORY` + `blocking`) once the lease has paid or receipted rent periods, payment slips, bank matches, old-system payments or a signed agreement. It used to cascade-delete all of that. **`PATCH /:propertyId/leases/:leaseId`** (Owner) edits an unsigned lease; a signed or ended one accepts notes only. A change to rent, dates or due day rebuilds only the untouched rent periods (UPCOMING/REMINDER_SENT, no payment, receipt, slip or bank match). **`POST /:propertyId/leases/:leaseId/end`** (Owner) records a move-out on or before today: status EXPIRED or TERMINATED, `end_date` set to the last day, the agreement end date kept in `notes`, later periods → WAIVED, unit and property `is_rented` recomputed. **`PATCH …/refund-deposit` is retired (410).** It never worked (it set a nonexistent `last_modified_by`); deposit returns belong to Money → Deposits. UI: `components/properties/LeaseEditModals.tsx` (✏️ Edit, 🚪 End lease on the lease row in property detail → Leases). "End lease" ≠ the Renewals tab's *Vacate*, which still only records a date (audit §3.11) |
| Document numbers | `src/lib/doc-numbers.ts` → `nextDocNumber(client, type)` | Rent receipts `RNT-YYYY-NNNNNN`, deposit receipts `DEP-…`, ticket refs `MNT-YYYY-NNNN`. Each is MAX+1 for its prefix and Trinidad year, under a transaction-scoped advisory lock, and **must** be called in the same transaction as the write that stores it. This replaced `COUNT(*)` numbering, which repeated rent receipt numbers |
| Tenant lookups | `src/lib/tenant-lookup.ts` | `findTenantByPhone` (WhatsApp; last-7 digits of phone/phone2/whatsapp_alt, ACTIVE lease first), `depositRecipient`, `checklistLease`, `tenantContact`. These exist because the lease table has **no** tenant contact columns (`docs/rules/properties.md`) |
| Lease lifecycle (2026-11-25, NOT deployed) | `routes/properties/lease-lifecycle.ts`, `lib/lease-stages.ts`; web `components/properties/LeaseLifecycleModals.tsx`, `lib/leaseStages.ts` | Stages DRAFT → SIGNED → ACTIVE → NOTICE → EXPIRED/TERMINATED, plus HOLDING_OVER (migration 067). Routes: `GET/POST /properties/:propertyId/leases/:leaseId/move-in`, `POST …/notice`, `POST …/notice/withdraw`. Creating a lease → DRAFT (`createLeaseTx`); Documenso completion and the wet-signed upload → SIGNED (`markLeaseSignedTx`); the daily check `advanceLeaseStages` runs inside `/send-reminders` and `/queue-arrears-escalation` (their responses carry `lease_stages`). **Not to be confused with** `lease-changes.ts` (edit, end, delete) or the renewals routes (which now create DRAFT renewals) |
| Unit status (2026-11-26, NOT deployed) | `lib/unit-status.ts` (`unitStateJoin`, `unitStateTx`, `unlistTakenUnitsTx`); web `lib/unitStatus.ts` | One status per unit, worked out on read: VACANT, LISTED, RESERVED, LET, OCCUPIED, NOTICE, plus `advertised`, `available`, `available_from`. Returned by `GET /properties/units` (filter `unit_status`) and `GET /properties/:propertyId/units`. Everything that offers a unit (booking page, `/book/<slug>` preview, WhatsApp bot list, schedule link, stale alert, SMS broadcast) reads `advertised`. `POST /properties/units/:id/list` → 409 `UNIT_NOT_AVAILABLE` unless the unit is free or on notice. **Not to be confused with** `prop_units.listing_status` (now only the advertise switch), `is_rented` (occupancy) or a lease's `status` (`lib/lease-stages.ts`) |
| HTML / date helpers (2026-11-25) | `src/lib/html.ts` → `escapeHtml`, `isoDate` | Used by the rent and deposit receipts. `escapeHtml` exists because a receipt opens in a tab the app itself opened, so markup in a tenant name would run with the app's origin. `isoDate` exists because node-pg returns a DATE column as a JS Date (no type parser is set); interpolated as is, it prints `Fri Jan 03 2042 00:00:00 GMT…` or, inside JSON, an ISO timestamp. Not the same as `book-preview.ts`'s local `escapeHtml`, which doesn't escape `'` |
| Google Calendar lib | `src/lib/google-calendar.ts` | `getAvailableSlots()` + `createCalendarEvent()` + `deleteCalendarEvent()` + `createAllDayCalendarEvent()` via Google Calendar v3 API (service account); `google-auth-library` npm dep; key read from `/opt/jag/jag-api/google-calendar-key.json` (volume-mounted), falls back to `GOOGLE_SERVICE_ACCOUNT_KEY` base64 env var |
| CRM calendar integration | `routes/crm/crm.ts` + `routes/internal/crm-calendar-backfill.ts` | All-day Google Calendar event created non-blocking when `follow_up_date` set on interaction; `calendar_event_id` stored back via `withTenantRLS` UPDATE; backfill endpoint `POST /internal/crm/backfill-calendar` for historical rows; ✓/⚠ sync indicator in CRM panel |
| WhatsApp lib | `src/lib/whatsapp.ts` | `sendTemplate()` + `sendText()` via Meta Cloud API |
| WA approvals | `routes/properties/wa-approvals.ts` | PENDING approval queue for RENT_FORMAL_DEMAND / RENT_LEGAL_NOTICE / DEPOSIT_RECON; approve-and-send + dismiss endpoints |
| WA inbox | `routes/properties/wa-inbox.ts` | Unified conversation timeline (WA messages + contact log); `prop_contact_log` entries. **Session 2026-08-03:** the sidebar groups a conversation on the **customer** side of each row (INBOUND → `from_number`, OUTBOUND → `to_number`), keyed by the last-7 `phoneKey()` (`src/lib/phone.ts`) instead of the exact phone string — so one person entered as `18687871973` and `8687871973` is a single chat, not two — and the business number is excluded so an outbound-only thread can never render as its own contact. The thread, contact-log, enquiry and unread-mark queries all match on the same last-7 key. No migration — application code only. See `docs/rules/properties.md` "Phone is the join key" |
| WA inbound media (2026-07-30) | `routes/internal/whatsapp-webhook.ts` + `routes/properties/wa-inbox.ts` | Inbound IMAGE/DOCUMENT/AUDIO messages are downloaded from Meta at webhook-receipt time (`lib/whatsapp.ts` `downloadMedia()`) and stored in MinIO (`BUCKET_DOCUMENTS`, key via `mediaObjectKey(ownerId,'wa-inbound',fromNumber,...)`), object key written into the pre-existing but previously-unused `prop_whatsapp_messages.media_url` column. `GET /properties/wa-inbox/media/:id` streams it back (requireAuth-gated, same pattern as tenant documents). Frontend: `TenantDetail.tsx` Messages tab and `PropertiesWhatsAppPanel.tsx` (main WA inbox) both render an `AuthedImg` thumbnail for IMAGE, an "Open attachment" link for DOCUMENT/AUDIO. Image/document captions are now also captured as `body` (previously discarded for every non-text message type). **Not named "media downloads" or similar elsewhere** — don't confuse with the doc-extraction pipeline (`docs/rules/finance.md`, local-filesystem PDFs only, unrelated system). No migration — `media_url` already existed in the schema, unpopulated. |
| WA outbound media / attach file (2026-07-30) | `lib/whatsapp.ts` (`uploadMedia()`, `sendMedia()`, `mimeToWaMediaType()`) + `routes/properties/wa-inbox.ts` (`POST /wa-inbox/:phone/send-media`) | The reverse of the row above — until this, 868-277-3726 could only send TEXT/TEMPLATE/INTERACTIVE/LIST outbound, no attach-a-file. Three-step Meta flow: multer-buffered upload → `uploadMedia()` (POST to Meta `/media`, returns a `media_id`) → `sendMedia()` references that id in the `/messages` call; the same bytes are also written to MinIO (`mediaObjectKey(ownerId,'wa-outbound',phone,...)`) and the row inserted into `prop_whatsapp_messages` (`direction='OUTBOUND'`, `media_url` set) so it renders in the thread identically to an inbound attachment via the existing `GET /wa-inbox/media/:id`. Subject to Meta's 24-hour customer-service-window rule — same constraint that already applied to free-form `sendText`, now also covers media. Frontend: 📎 button + hidden file input in `PropertiesWhatsAppPanel.tsx` compose row only (`TenantDetail.tsx` Messages tab is read-only, no composer, so nothing to add there). `tenancyApi.sendWaInboxMedia()` in `api/tenancy.ts`. No migration — reuses `media_url`. |
| WhatsApp payment-slip OCR (2026-07-30) | `routes/internal/whatsapp-webhook.ts` (`handlePaymentSlipImage`), `lib/rent-payment-ocr.ts`, `routes/properties/rent-schedule.ts` (`recordRentPayment` export, `GET /:id/payment-slip`, `POST /:id/dismiss-ocr`), `components/properties/PropertiesRentSchedulePanel.tsx` | Any inbound `image` message from a phone matched to an active lease is read with Gemini vision (`extractPaymentSlip()`). If it's recognised as a payment slip, the extract is attached to the tenant's earliest unpaid `prop_rent_schedule` period (`ocr_review_needed = true`) and Robert gets a tier-1 notification — **the receipt is never sent automatically, however confident the read**; he must open Tenant → Rent, see the slip photo next to the OCR-prefilled amount/date, and click Confirm & Send Receipt, which is what actually calls `recordRentPayment()`. A false positive can be dismissed via `POST /:id/dismiss-ocr` without recording anything. **Not gated on the `isPaymentKw` caption keyword** — tenants essentially never caption the photo, and `if (!body) return;` in `processInboundMessage` was fixed to `if (!body && !mediaObjectKeyVal) return;` since it previously exited before this could run for an un-captioned image. Migration `064` (not yet applied to production). See `docs/rules/properties.md`. |
| Delete Application (2026-07-30) | `routes/properties/applications.ts` | `DELETE /properties/applications/:id` — Owner only, hard delete. Previously there was no way to remove an application at all (Approve/Reject only shows while PENDING/UNDER_REVIEW, so an already-APPROVED test/bad row had no exit). Blocked (409) if `tenant_id` is set or a `prop_deposits` row references it; `prop_application_documents` cascades via FK, their MinIO objects are cleaned up explicitly (best-effort). UI: red "Delete Application" link + confirm modal on the application detail pane, always visible regardless of status (server enforces the guards). |
| MinIO lib | `src/lib/minio.ts` | Added `getPresignedGetUrl()` (1h TTL for web display, 7-day TTL for Facebook photo posts) |
| Notifications producer (session 26) | `src/lib/notifications.ts` | `enqueueNotification()` — non-blocking owner-recipient insert into `notification_queue` (jag_core); RLS via `withOwnerRLS(corePool, recipient,...)`; `NOTIFY_OWNER_USER_ID` env (fallback = Robert's id). Wired into expenses `/submit`, maintenance create (P1/P2) + `/check-sla`, enquiries create |
| Notifications endpoints (session 26) | `routes/notifications.ts` | Added `GET /notifications/unread-count` + `PATCH /notifications/read-all` (alongside existing `GET /` + `PATCH /:id/read`) |
| Succession by-id (session 26) | `routes/succession/index.ts` | `GET /succession/documents/:id` — returns full row incl. `storage_path` for download (list view omits it) |

### Vehicle Owner Options (VEHICLE_OWNER_OPTIONS const)
`JAG Holdings`, `JABCO`, `JAG Properties`, `JAG Entertainment`, `JAG Finance`, `Personal — Robert`, `Personal — Brian`, `Personal — Phillip`, `Other`

---
