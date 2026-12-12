# Properties / tenancy rules

> Split out of CLAUDE.md. Read this before touching leases, tenants, receipts, or the tenancy chain.

### Landlord identity on tenant-facing documents (session 40)
Tenancy agreements and receipts are legally with **Robert Johnson-Attin personally**, not "JAG Properties" as an entity — the lease PDF (`lib/lease-pdf.ts`) has always named him as Landlord. Receipts (rent + deposit, both PDF/HTML and WhatsApp text/templates) must show a "Landlord: Robert Johnson-Attin" line — the JAG Properties brand/logo can stay as the header, but the legal party must be named. Any new tenant-facing document (new receipt type, new template) should follow this pattern from the start.

### `prop_lease_agreements` has no tenant contact or rent-amount columns (audit 2026-11-24, fixed 2026-11-25)
The lease has no `tenant_phone`, `tenant_name`, `rent_amount_ttd` or `last_modified_by` columns. Contact details live on
`prop_property_tenants` (join on `tenant_id`), and rent is `monthly_rent`. This mistake was fixed twice before (rent-schedule
`send-reminders` and the webhook's active-lease lookup). The 2026-11-24 audit found **four more**: the `deposits.ts` receipt
fallback, `deposits.ts` reconcile, the `handover.ts` ENTRY welcome pack, and the lease-row refund-deposit. The same sweep found
queries against two *dropped tables*: `prop_maintenance_requests` (financial summary, property delete) and `prop_insurance`
(property delete). PostgreSQL rejects an unknown column or table at parse time, so these failed on **every** call. Where
the query ran in its own `withOwnerRLS` *after* the write had committed, the save succeeded while the screen showed an
error, and a retry could duplicate the record.

**Rules:**
- Use the lookups in `src/lib/tenant-lookup.ts`, which `__tests__/leasing-fixes.test.ts` runs against a schema built from
  every migration. A new query against the lease table gets the same test.
- Anything that runs *after* a committed write (WhatsApp, notifications, approvals) goes in its own `try/catch` and logs
  on failure. It must never turn a saved write into an error response.
- When you fix one instance, grep for the rest.

### Never delete a lease that has history — end it (2026-11-25)
`ON DELETE CASCADE` from `prop_lease_agreements` reaches `prop_rent_schedule` (and from there `prop_rent_bank_matches`) and
`prop_renewal_notices`, so deleting a lease used to destroy paid periods, receipt numbers and payment slips. It also used
to be the only way to mark a unit vacant. `deleteLeaseTx` now refuses (409 + `blocking`) once a lease has any money
history or a signed agreement. Use **End lease** (`endLeaseTx`) for a move-out and **Edit lease** (`updateLeaseTx`) for a
correction to an unsigned lease (`routes/properties/lease-changes.ts`). Anything new that is a child of a lease must be
added to `deleteLeaseTx`'s blocking check if losing it would lose a record of something that happened.

### Document numbers: `nextDocNumber()`, inside the writing transaction (2026-11-25)
Rent receipts, deposit receipts and maintenance ticket refs come from `src/lib/doc-numbers.ts`. Never use `COUNT(*)`: the
rent-receipt version repeated numbers outright, and the others raced. Call it with the same client as the INSERT/UPDATE
that stores the number, because the advisory lock lasts until COMMIT. A new numbered document type gets an entry in
`DOC_TYPES` there.

### Lease stages: go through `lib/lease-stages.ts`, never `status = 'ACTIVE'` (2026-11-25)
A lease is DRAFT → SIGNED → ACTIVE → NOTICE → EXPIRED | TERMINATED, or HOLDING_OVER past its end date (migration 067).
A tenant on NOTICE or HOLDING_OVER still lives there, so "occupied" is `OCCUPYING` (ACTIVE, NOTICE, HOLDING_OVER) and
"current" is `CURRENT` (OCCUPYING plus SIGNED). Before 067 a lease was created ACTIVE, so an unsigned lease counted as
occupied, and code everywhere tested `status = 'ACTIVE'`.
- Stage changes go through `lease-lifecycle.ts` and `lease-changes.ts`. A new lease is a DRAFT. Signing, either way, is
  `markLeaseSignedTx` in the same transaction as the signature record. A new tenancy's rent months are created only by the
  move-in payment (deposit + first month, Robert 2026-11-25); a renewal's at signing.
- A query that joins a unit to "its" lease must pick one (LATERAL … ORDER BY occupying first … LIMIT 1). A unit can have
  a lease on notice and the next tenant's signed lease at the same time.
- Anything leases need daily goes in `advanceLeaseStages`, which runs inside the rent crons, not in a new cron.

### Unit status: go through `lib/unit-status.ts`, never `listing_status` or `is_rented` alone (2026-11-26)
A unit's one status (VACANT, LISTED, RESERVED, LET, OCCUPIED, NOTICE) is worked out on read from its leases and its
listing switch (`unitStateJoin`). `listing_status` is now only Robert's "advertise this unit" switch, and `is_rented`
only occupancy. Reading either on its own is how a let unit stayed on the booking page and in the WhatsApp bot.
- Anything that offers a unit (booking page, link preview, bot, schedule link, broadcasts, alerts) filters on
  `advertised`. Anything that decides whether a unit can take a new tenant uses `available`.
- When a unit is let, the switch goes off (`unlistTakenUnitsTx`): at signing, on a withdrawn notice, when it is marked
  occupied by hand, and in the daily lease check. Only Robert's List switches it on: not a lease ending, and not a
  completed EXIT checklist.
- Marking occupancy by hand (`PATCH … is_rented`) is only for a unit with no lease on file. With one, it's a 409.

### Applicant → lease goes through `leasing-handoffs.ts`; decisions are made once (2026-12-11)

- An approved applicant's tenant and lease come from `setUpLeaseFromApplicationTx` / `createTenantFromApplicationTx` in
  `routes/properties/leasing-handoffs.ts`. Both are safe to repeat (same tenant, same draft). Don't write another
  INSERT into `prop_property_tenants` from an application: the old route made a duplicate tenant on every click.
- Tenant reuse needs the same last-7 phone key **and** the same first name or ID number. The phone key alone is a
  grouping aid; two people can share it.
- `prop_lease_agreements.application_id` and `prop_enquiries.tenant_id` (migration 068) are the trail
  enquiry → application → tenant → lease. Set them whenever one becomes the other.
- `/decide` only changes PENDING/UNDER_REVIEW. To change a decision, `POST /applications/:id/reopen`, which is refused
  once a lease exists for the application.
- The daily lease check (`advanceLeaseStages`) also opens renewal notices 90 days out and closes enquiries waiting on the
  prospect after 30 days with no contact (`closed_reason = 'NO_RESPONSE_30D'`). Anything that contacts a prospect must
  bump `prop_enquiries.last_contact_at`, or a live conversation can be closed. Enquiries waiting on Robert
  (APPLICATION_RECEIVED, SCREENING) are never auto-closed.

### Receipts and other hand-built HTML escape every stored value (2026-11-25)
The rent and deposit receipts are HTML strings opened as a blob in a tab the app itself opened (`api/client.ts` `openHtml`),
so markup inside a stored value runs with the app's origin. Tenant names come from the public application form, and payment
references can come from OCR of a tenant's slip photo. Wrap **every** interpolated value in `escapeHtml()` (`src/lib/html.ts`),
system-generated ones included, and print DATE columns with `isoDate()` (`docs/rules/db-rls.md`).

### Recording rent: one payment per month, LATE is a sweep (2026-11-25)
- `recordRentPayment()` locks the month's row. The same payment sent again (amount, date, method, reference) is a replay:
  200, `replayed: true`, no new receipt number, no second WhatsApp receipt. A different payment on a PAID month is 409
  `ALREADY_PAID`, and any payment on a WAIVED month is 409 `PERIOD_WAIVED`. A PARTIAL month still takes a new amount that
  **replaces** the old one. A real per-payment key needs the tenant ledger (audit §4.2), not a column on the month.
- LATE is set by `markLatePeriods()` (every UPCOMING/REMINDER_SENT month past its due date), which the D+1 and escalation
  endpoints run first. **Never set a status inside a message send.** The old D+1 code did that, so a failed send meant the
  month was never late, never in the brief's count, and never escalated.
- Anything sent to a tenant about being late skips a month with `ocr_review_needed` (they've sent a slip; Robert hasn't
  looked yet).

### Tenant record — full tenancy-chain linking (session 44)
Robert asked why a deposit taken right after application approval (before a lease existed) wasn't sending its receipt or showing under the Tenant record. That one question turned into a systematic sweep — asked "check the same gap" module by module across the whole tenancy flow — and the same underlying gap recurred independently in **seven** record types, each needing a slightly different fix depending on whether the data link existed at all:

**No `tenant_id`, no reliable FK path at all (needed a migration + creation-time resolve):**
- **Deposits (`prop_deposits`)** — only resolved to a tenant via `lease_id -> prop_lease_agreements.tenant_id`, so a deposit recorded before a lease existed couldn't send its WhatsApp receipt (`deposits.ts` only looked up an ACTIVE lease's phone) or appear anywhere on the Tenant record. **Fix (migration 052):** added `application_id` + `tenant_id`. `POST /properties/deposits` now accepts `application_id`, resolves the WhatsApp recipient from the application's `full_name`/`phone` first (available immediately on APPROVED, no lease needed) falling back to an active lease, and sets `tenant_id` immediately if `lease_id` is given. Frontend deposit form gained a "From Approved Application" picker.
- **Applications (`prop_applications`)** — `create-tenant` only ever read FROM the application, never wrote a link back, so the trail dead-ended the moment the tenant existed. **Fix (migration 053):** added `tenant_id`, backfilled by `create-tenant`; `GET /properties/applications` gained a `tenant_id` filter.
- **Maintenance tickets (`prop_maintenance_tickets`)** — had a nullable `lease_id` but the **frontend form never actually sends it** (`PropertiesMaintenancePanel.tsx` has zero `lease_id` references), so relying on it the way deposits was fixed wouldn't have worked. **Fix (migration 054):** added `tenant_id`, resolved from `lease_id` if given, else from the unit's active lease at ticket-creation time — `unit_id` is the reliable field (required unless the ticket is building-wide with no unit).
- **Handover checklists (`prop_handover_checklists`)** — had an optional `lease_id` that the frontend *does* collect via a picker (unlike maintenance tickets), but it's optional, and **no general list route existed at all** — only `GET /unit/:unitId`. **Fix (migration 055):** added `tenant_id`, resolved the same way as maintenance tickets (`lease_id` if given, else unit's active lease); added `GET /properties/handover?tenant_id=` from scratch.

**`lease_id NOT NULL` already — data link intact, just missing a query + UI (no migration needed):**
- **Leases (`prop_lease_agreements`)** — every route was nested under `/:propertyId/leases` — no way to query "this tenant's leases" without already knowing the property. **Fix:** new `GET /properties/leases?tenant_id=`.
- **Renewal notices (`prop_renewal_notices`)** — `GET /properties/renewals` took no query params at all. **Fix:** added `tenant_id` filter (join through `lease_id`). **Bonus bug found in the same query:** it referenced a nonexistent `l.rent_amount_ttd` column (real column is `monthly_rent`) — same recurring typo already documented once in `listing.ts` — meaning the Renewals panel had likely been 500ing on every load. Fixed the column name in the backend query and the two frontend reads that used it.
- **Rent schedule (`prop_rent_schedule`)** — list route already supported `lease_id`/`unit_id`/`status`/`year` filters, just not `tenant_id`. **Fix:** added `tenant_id` filter (join through `lease_id`).

**Backfill on lease creation:** `POST /:propertyId/leases` now backfills `tenant_id` (and `lease_id` where relevant) onto any pre-existing deposit, maintenance ticket, or handover checklist on that unit with `tenant_id IS NULL` — covers records created the old way, before a lease was on file.

**Frontend:** `TenantsPanel.tsx` gained eight per-tenant buttons/modals total — **Docs, Deposits, Leases, Applications, Maintenance, Renewals, Handover, Rent** — same modal pattern each time (fetch by `tenant_id`, status-color badge, print-receipt/download link where applicable).

**Pattern worth remembering:** when a new soft-linked record type is added to the tenancy flow, check three things up front rather than finding them one at a time — (1) does it carry a durable FK back to the tenant (or a *reliable* chain to reach one — a nullable, frontend-uncollected `lease_id` doesn't count), (2) is there an API query scoped by that FK, (3) is there a Tenant-record UI surface for it. This recurred independently in 7 of 7 record types checked.

### Flat `/properties/*` routes must be mounted from index.ts (session 50)
`routes/properties/properties.ts` declares `GET /:id`. Express matches router layers in
registration order, so **any flat route declared in that file below `GET /:id` is dead** —
the request is captured by `/:id`, fails `UUIDParam.safeParse`, and returns
`422 VALIDATION_ERROR`. This is not theoretical: session 44's `GET /properties/leases` was
added at the bottom of `properties.ts` and never worked once. The frontend's `api.get`
throws on `!res.ok`, React Query's `data` goes undefined, the `= []` default renders, and
the user sees "No leases on file for this tenant." — a broken endpoint wearing an empty
state's clothes.

**Rule:** a new flat `/properties/x` route goes in its own file and is mounted in
`routes/properties/index.ts` above `propertiesRouter.use('/', propRoutes)`, alongside the
tenancy routers. The comment there already says this; obey it. `review-queue`, `arrears`
and `lease-expiry` are safe only because they happen to sit above `GET /:id` in the file.

**Corollary for UI:** never render the same message for "loading", "request failed" and
"genuinely empty". `components/properties/TenantSectionState.tsx` is the shared component
for this — an error shows the error, an empty section says *why* it is empty.

**Third instance, session 52:** `GET /properties/units` hit the same trap by construction and
was mounted correctly from the start (`routes/properties/units-list.ts`). Two things that make
this one safe to copy: mounting `propertiesRouter.use('/units', unitsListRouter)` above
`propRoutes` does **not** break the pre-existing `POST /units/alert-stale` or `/units/:id`
listing routes registered further down, because the new router declares only `GET '/'` and
everything else falls through; and multi-segment paths like `/units/:id/photos` were never at
risk from `/:id` in the first place — only single-segment ones are.

### "A row exists" is not "the thing happened" (session 52)
Robert opened Tenant 360 and saw a **13 July handover that has not happened**. The lifecycle
timeline marked the step DONE because a `prop_handover_checklists` row existed, and labelled it
with that row's `created_at` — i.e. the day the checklist was *drafted*, rendered as the day the
tenant took possession. The table has had `completed_at`, `tenant_signed_at` and
`manager_signed_at` since migration 018; the timeline read none of them.

The same defect sat one step earlier and nobody had hit it yet: `latest_viewing_at` is
`max(v.scheduled_at)` over **all** `prop_viewings` rows regardless of `status`, so a viewing
booked for next week — or one already `CANCELLED` / `NO_SHOW` — marked Viewing as done.
`enquiries.ts` now also returns `completed_viewing_at` (`status = 'COMPLETED'` only); they are not
interchangeable, and anything asserting a viewing *happened* must read the completed one.

**Rule:** before a derived step claims something is done, find the column that records
*completion* and read that. If the table has no such column, the step cannot be marked done —
show the draft/booking with a label that says so ("checklist started 13 Jul", "booked 4 Aug")
rather than a bare date, because a bare date under a step reads as the date it completed. Same
family as `UNKNOWN` vs `PENDING` and the utilities-scoring rule below: the timeline is only worth
having if every mark on it is evidence, not inference.

### Do not score a field whose "unset" is indistinguishable from its default (session 52)
`UnitsPanel`'s listing-readiness column scores photos, description and rent — not utilities.
`wasa_included`, `electricity_included` and `internet_included` are `BOOLEAN DEFAULT FALSE`
(migration 022), so "this unit does not include WASA" and "nobody has filled this in yet" are
the same stored value. A ✗ there would look like a fact and be a guess. Same rule as the
Tenant 360 timeline's `UNKNOWN` vs `PENDING`. Before adding a field to any completeness or
readiness score, check whether its schema can actually represent "not answered".

### Properties tab ids are a public contract (session 52)
`?tab=` on `/properties` is consumed by the notification bell, WhatsApp deep links and
whatever Robert has bookmarked. Renaming a tab id without an alias silently drops every one
of those callers onto the default tab — a failure with no error message. `pages/Properties.tsx`
carries `LEGACY_TAB_IDS` + `resolveTab()`; add an entry there whenever an id changes, and note
that it must be applied both at mount **and** inside the `?tab=` `useEffect`, since a deep link
can arrive while the page is already open.

### Tenant links must not be routed through the lease (session 50)
Migrations 052–055 gave deposits/tickets/handover a `tenant_id`, but the resolution paths
all assumed a lease or an application existed. With the portfolio between tenancies (every
unit VACANT, all leases EXPIRED) the unit-`ACTIVE`-lease lookup resolved to null for every
record, so real deposits sat unattached and invisible on the tenant record. Deposits and
maintenance tickets now accept an explicit `tenant_id` from the form (resolution order:
explicit → `lease_id` → `application_id` → unit's most relevant lease, ACTIVE preferred
then most recently started). Migration `063` backfilled the historical rows.

**When adding any tenancy record type: give the form a way to name the tenant directly.**
Deriving it from a lease is a convenience, never the only path.

### Rent has one source of truth: `prop_rent_schedule` (session 50)
`prop_rent_payments` and `prop_rent_schedule` were two parallel rent systems with separate
record-payment endpoints and separate receipt numbering, neither writing to the other —
rent recorded in Tenancy Ops → Rent did not move the Dashboard arrears figure, which reads
`prop_rent_payments`. Consolidating onto `prop_rent_schedule` under STD-13. Until the
contract step drops `prop_rent_payments`, treat `prop_rent_schedule` as authoritative and
do not add new readers of `prop_rent_payments`.

### Creating a lease does NOT create its rent schedule (session 52)
`prop_rent_schedule` rows are only ever written by `generateRentSchedule()`, and nothing
calls it on lease creation. Its callers are `renewals.ts` (on renewal) and — since session
52 — the **Generate Rent Schedule** button on the lease row in property detail → Leases.
Before that button existed there was no UI path at all, and a signed, active, ACTIVE-status
lease with an empty schedule looked completely normal from every screen while silently
producing no reminders, no arrears and no dashboard figure. **When a lease is created by
any route, check the schedule exists.** The generator is idempotent
(`ON CONFLICT (lease_id, period_year, period_month) DO NOTHING`), so re-running it is the
cheap way to be sure. Note also that `GET /properties/rent-schedule` filters by
`lease_id` / `unit_id` / `tenant_id` / `status` / `year` but **not by property** — a
per-property view has to fan out per lease.

**But generating it is not free of side effects (noted 2026-11-24):** the rent reminder
crons WhatsApp the tenant from the business number exactly 5 days before each due date
(once; until 2026-11-25 it was every day from D-5 until paid) and again at D-1. Generate
a schedule for a lease starting next week and the tenant gets a rent reminder within
days — before they have signed or paid a deposit. And `POST
/:propertyId/leases` inserts the lease as **`ACTIVE` immediately** (there is no draft
status) and flips `is_rented` on the property and unit. So for a not-yet-signed tenancy:
create the lease (to generate the agreement PDF), but generate the schedule only once the
tenancy is actually going ahead.

### Phone is the join key for anything that predates the tenant record (session 51)
`prop_enquiries` and `prop_viewings` carry **no `tenant_id`** — they exist before a tenant
record does, and nothing back-fills a link when the tenant is finally created. The
prospect's phone number is the only join available.

Phones are stored in whatever format they arrived in: `prop_enquiries.prospect_phone` holds
both `18682912786` and `251-6802` in real data, and tenants are typed by hand as
`+1-868-…`. **Never match phone numbers with `=`.** `GET /properties/enquiries?phone=`
compares the last 7 digits of each side
(`right(regexp_replace(prospect_phone,'\D','','g'), 7)`) — 7 is the T&T local subscriber
number, specific enough to identify a person and short enough to survive a missing country
or area code. A shorter input matches nothing rather than everything.

WhatsApp is the same problem with a server-side answer. `prop_whatsapp_messages` stores
the E.164 digits Meta sent (`18682912786`), outbound rows store the business number
(phone-number-id `1184193838112120`) as `from_number` with the customer as `to_number`,
and a manually-typed enquiry can enter the phone without a country code (`8687871973`).
Since session 2026-08-03 every linkage point uses **`phoneKey()`** (`src/lib/phone.ts`) —
strip non-digits, keep the last 7 (the TT subscriber number, same convention as the
enquiries `?phone=` filter above) — instead of matching the exact phone string. A "chat"
or "thread" is one person, keyed on the last-7 of the customer number, whatever format the
number was entered in. `phoneKey()` is a grouping/dedupe aid only, never something we dial
or display. (`waNumber()` in `TenantDetail.tsx` still exists for the frontend's display
side.) The WA inbox sidebar groups each row on the **customer** side (INBOUND →
`from_number`, OUTBOUND → `to_number`) keyed by last-7, surfaces the most recent full
number string, sums unread across the key, and excludes the business number so an
outbound-only thread can never render as its own contact. New enquiries are **merged into
an open enquiry** for the same last-7 key rather than blind-inserting a second record
(`enquiries.ts` POST returns `merged: true`; `whatsapp-webhook.ts` NEW_LEAD reuse and
`viewings.ts` public screening reuse the same key) — this only prevents *future* splits;
existing duplicate `prop_enquiries` rows are not auto-merged.

**Tenant detection on inbound WhatsApp (2026-11-25):** the webhook decides "is this a tenant?" with
`findTenantByPhone()` (`src/lib/tenant-lookup.ts`): the last-7 key across `phone`, `phone2` and `whatsapp_alt`, ACTIVE lease
first. It runs **before** the enquiry step. It used to be an exact `pt.phone = $1` that ran after it, so tenants typed as
`+1-868-…` were treated as prospects: filed as NEW_LEAD, sent the unit-list greeting, no slip OCR, no ticket. A tenant never gets a new
enquiry row now. Several tenant rows can share a number (test records do), so an exact full-digit match on `phone` wins ties.

### Two intake paths into prop_property_tenants, only one links the application (session 2026-07-30)
`POST /applications/:id/create-tenant` creates a tenant and backfills `prop_applications.tenant_id`.
`POST /properties/tenants` (the "+ Add Tenant" button, `tenants-mortgage.ts`) is a second, fully
independent path into the same table that never looked at `prop_applications` — so a tenant added
by hand for someone who already has a real, approved application on file showed up with "0
applications" and a Tenant 360 timeline permanently stuck on Application/Approved, exactly the
"row exists is not the thing happened" failure mode, just inverted: the thing *had* happened and
the row *didn't* exist where the derivation looked. **Fixed:** `POST /properties/tenants` now
searches `prop_applications` for an unlinked row matching the new tenant's phone (last-7-digit
match — same rule as the enquiries `?phone=` filter below, since phone formats are inconsistent
across intake paths) and links it on create. This only fixes new tenants; a one-time backfill was
needed for tenants already added before the fix. **When adding any second way to create a record
that another flow already links elsewhere, check whether the new path needs the same linking —
this is the third time in this file a soft-linked record type has skipped its link (see the
application/tenant-chain sweep above).**

### resolveOwnerContext() picks the wrong "Owner" if a stale test account exists (session 2026-07-30)
Cron jobs (`jag-cron-service` client) and the auditor portal (Wife's login) both authenticate as
someone other than Robert, then need to borrow his real owner scope — `middleware/auth.ts`'s
`resolveOwnerContext()` does this by picking "the first active user with an active Owner role,
ordered by `created_at`". A leftover test fixture, `testuser@jag.test`, was still `is_active =
true` with an active Owner role and had been created ~90 seconds before Robert's real account —
so every cron-authenticated request (`send-reminders`, `send-reminders-d1`, `send-missed-d1`,
`queue-arrears-escalation`, and anything else on that path) was silently scoped to an owner_id
that owns nothing. No errors anywhere: the SQL was valid, just scoped to the wrong tenant, so
every batch endpoint returned `{sent: 0}` and looked like it was working. **This is not something
`docs/rules/db-rls.md` catches** — RLS did exactly what it was told; the bug was upstream, in
which identity got handed to RLS. **Fix:** deactivate stray test users the moment they're found
(`UPDATE users SET is_active = false`), and restart `jag-api` — `ownerContextCache` has a 5-minute
TTL and won't self-correct faster than that. **There must only ever be one `is_active = true` user
with an active Owner role in `jag_core`** — if a second one is ever created (test fixture, a
future co-owner before succession activation, anything), this function silently breaks for every
cron job and the auditor portal simultaneously, with no error to signal it.

### WhatsApp payment-slip OCR — always requires Robert's confirmation, never auto-sends (session 2026-07-30, provisional)
`processInboundMessage()` in `whatsapp-webhook.ts` had a dead `isPaymentKw` branch that just logged
`PAYMENT_CONFIRM_FLAG` and did nothing — a tenant saying "paid" (or, far more commonly, just sending
a photo with no caption) produced no receipt and no owner notification. Two bugs stacked on the same
gap: (1) a tenant proving payment almost never captions the photo, so gating on a payment *keyword*
alone would only ever catch the rare captioned slip; (2) the function's very first line for any
non-text message, `if (!body) return;`, exited **before** the payment logic could run at all for an
un-captioned image — fixed to `if (!body && !mediaObjectKeyVal) return;`.

**Design:** any inbound `image` message from a phone matched to an **active lease** (not just a
payment keyword) now runs through Gemini vision (`lib/rent-payment-ocr.ts`, same `GEMINI_API_KEY`/
`GEMINI_MODEL` env vars as `listing.ts` suggest-price) to read amount/date/reference off the slip.
If the read doesn't look like a genuine payment slip at all (`looksLikePaymentSlip: false`, or OCR
unavailable), `handlePaymentSlipImage()` does nothing — no reply, no notification, same as before
this feature existed, so an ordinary un-captioned photo (e.g. a maintenance picture) doesn't misfire.

**The receipt is never sent automatically, however confident the OCR read is** — Robert explicitly
asked for this: every recognised payment slip is attached to the tenant's earliest unpaid/partial
`prop_rent_schedule` period (`ocr_extracted_amount_ttd`, `ocr_extracted_date`, `ocr_confidence`,
`payment_slip_object_key`, `ocr_review_needed = true`, migration `064`) and Robert gets a tier-1
in-app notification. The tenant gets a neutral "we're confirming it" reply — never anything implying
the payment is accepted. `recordRentPayment()` (exported from `rent-schedule.ts`, shared with the
manual Record Payment button) — the only thing that actually posts the payment and sends the
`jag_rent_receipt_full_v2`/`jag_rent_partial_payment` WhatsApp receipt — is called **only** when
Robert clicks Confirm & Send Receipt in the Rent panel (`PropertiesRentSchedulePanel.tsx`), which
pre-fills from the OCR extract and shows the slip photo (`GET /rent-schedule/:id/payment-slip`) so he
has something to actually verify against. `POST /rent-schedule/:id/dismiss-ocr` clears a false
positive without recording anything. `recordRentPayment()` infers `payment_source` (`WHATSAPP_OCR`
vs `MANUAL`) from whether the row already carries a slip, rather than the manual form having to say
so, and `COALESCE`s the OCR extract columns rather than nulling them out on confirm — losing that
audit trail on the exact action meant to close it out would defeat the point.

**This manual-confirm gate is provisional, not a locked decision** — Robert wants it "only until I
gain confidence on the process and the correctness of the OCR reading." When he asks to turn on
auto-send, the change is small (in `handlePaymentSlipImage()`, call `recordRentPayment()` directly
on a confident amount match instead of only flagging `ocr_review_needed`) and doesn't need migration
`064` touched again — but don't make that change without being asked.

### Payee verification (session 2026-07-30, found in the first live test)
Amount/date matching alone is not proof a slip is rent paid to this landlord — a tenant's slip can
be a perfectly genuine bank transfer confirmation and still be for a payment to someone else
entirely. The first real test caught exactly this: a HIGH-confidence, correctly-read slip that
simply wasn't paid to Robert. **Fix (migration `065`):** the Gemini prompt (`lib/rent-payment-ocr.ts`)
is now given the actual expected payee (`getPaymentDetails()` — name/bank/account) and asked to read
the slip's recipient and judge `MATCH` / `MISMATCH` / `UNKNOWN`, plus return the raw recipient text
so it's human-checkable rather than trusted blindly. `ocr_recipient_name` and `ocr_payee_match` are
stored on the period. A `MISMATCH` gets its own loud notification title (prefixed `⚠️`), a red badge
on the Rent panel row (replacing the normal amber "slip received" badge), and a red warning banner
in the confirm modal naming who it actually appears to be paid to. **Never auto-blocked** — Robert
still has the final call (e.g. a tenant who pays into a joint/family account) — but it must never be
easy to miss. `UNKNOWN` (recipient not legible) gets an amber "verify by eye" note instead of a hard
warning, since most real slips crop tightly around amount/date and won't always show the recipient.

### Records written by hand must pre-stamp the automated-message timestamps (2026-11-24)
`send-post-viewing-links` WhatsApps an application link to **every** `COMPLETED` viewing whose
`post_viewing_app_link_sent_at` is NULL and whose enquiry is `VIEWED`, and the reminder crons
key on `reminder_24h_sent_at` / `reminder_1h_sent_at` being NULL. Those columns only meant
"already sent" because the public booking flow was the only writer of `prop_viewings`. The
off-platform **Log viewing** path (`logViewingTx`) stamps all four on insert — otherwise a
viewing Robert did in person would get the prospect an automated "here's your application
link" days later, and reset the enquiry to `APPLICATION_SENT`. **Any new path that inserts a
row a cron sweeps (viewings, rent periods, renewals…) must decide, per timestamp, whether the
cron should fire for it — NULL means "send".** Same family: `/decide` WhatsApps the applicant
unless `notify_applicant: false`.

### Lifecycle state is derived, and "unknown" is not "not yet" (session 51)
Nothing in the schema records where a tenant sits between enquiry and handover.
`deriveLifecycle()` in `components/properties/TenantTimeline.tsx` computes it from records
the detail pane has already fetched — it adds no queries and stores nothing, so it cannot
drift from the data.

It distinguishes four step states, and the fourth is the point: `UNKNOWN` means the
evidence is unreachable (no phone on file, so we cannot tell whether this person enquired),
which is **not** the same as `PENDING` ("hasn't happened yet"). Collapsing the two would
state a guess as a fact — the same failure as rendering loading, failed and empty with one
shared message, which is what hid the dead `GET /leases` route for six sessions.
