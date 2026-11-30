# Leasing audit — JAG Properties (2026-11-24)

> Robert asked for a complete review of every step of the leasing flow: what's broken, what can be
> simplified, what's missing, and how it compares with the popular landlord platforms.
>
> **Method:** read the code (API routes, schema migrations, cron scripts, UI) against the original
> design (`JAG_PROPERTY_TENANCY_BUILD_SPEC.md`) and `docs/rules/properties.md`; benchmarked against
> the TurboTenant, Buildium, RentRedi and DoorLoop feature pages; checked the T&T tax and legal
> points the lease template itself relies on.
>
> **Not done:** no production queries, nothing executed, no tests run.
> "Confirmed" means traced through code **and** schema. It does not mean observed in production.
> §9 lists questions for the attorney. Nothing here is legal advice.
>
> **Status (2026-11-25):** everything in §2 is fixed, tested (`__tests__/leasing-fixes.test.ts` against all 66
> migrations) and **deployed 2026-11-25** (commit `eed13c7`): the eight bugs, four fixes of the same kind, and the
> smaller items. The tenant crons now run at 08:00–09:00 TT. See the "Fix status" box in §2. §3–§9 are still open.

---

## 1. Verdict

The **front of the funnel** is in good shape and was hardened recently: listing → enquiry →
screening → viewing → application (merge-on-POST, off-platform intake, screening gate). It is
ahead of the market on WhatsApp, which is how T&T tenants actually communicate.

Everything **after "lease created"** has three structural gaps:

1. **The lease has no lifecycle.** A lease is created `ACTIVE`, can't be edited (only deleted), and
   nothing ever ends it. Occupancy, reminders and arrears all depend on that status, so they inherit the gap.
2. **Rent has no ledger.** Each month has one payment slot, and a second payment overwrites the first.
   The lease promises late fees that are never charged.
3. **The unit has no single status.** A let unit stays advertised, and a vacated unit stays "rented".

There are also **eight live bugs** (§2). Three make a screen show an error after the save has
already succeeded. One probably makes the tenant WhatsApp automation treat most tenants as prospects.

The system also can't yet support one new obligation, the **Landlord Business Surcharge**.
The Q4 payment is due **31 Dec 2026** and is calculated on gross rent collected, a figure the
platform can't produce reliably today (§6.1).

---

## 2. Fix now — live bugs

| # | What breaks | Where | Fix | Size |
|---|---|---|---|---|
| 1 | **Record deposit** saves, then shows an error, and the WhatsApp receipt is never sent. A retry creates a **second deposit**, because the form makes a new idempotency key on every click. This happens for any deposit with a payment method that isn't linked to an application with a phone on file. | `deposits.ts:137` selects `tenant_phone, tenant_name` from `prop_lease_agreements`, which has no such columns. Key: `PropertiesDepositsPanel.tsx:89` | Join `prop_property_tenants` as `renewals.ts:86` does. Generate the key when the form opens, not inside `mutationFn` | S |
| 2 | **Deposit reconcile** always errors after the status change is saved. The DEPOSIT_RECON approval is never queued, and a retry fails with "not in HELD status". | `deposits.ts:214`, same missing columns | Same join | S |
| 3 | **Completing an ENTRY handover** always errors after saving, and the welcome pack is never sent. This fires on move-in day. | `handover.ts:216` reads `tenant_phone`, `tenant_name` and `rent_amount_ttd`; the real rent column is `monthly_rent` | Same join + `monthly_rent` | S |
| 4 | **WhatsApp matches tenants on the exact phone string.** Meta sends `18682912786`, but tenants are typed in by hand as `+1-868-…`. When the match fails, payment slips aren't OCR'd and "the sink is leaking" opens no ticket. Every sender is also filed as an *enquiry* first, so a tenant can get the prospect greeting ("we currently have a few units available…"). It does work for a tenant whose phone happens to be stored as the exact digits Meta sends. | `whatsapp-webhook.ts:492` (`pt.phone = $1`) breaks the documented "never match phones with `=`" rule | Use `phoneKey()` on `phone`, `phone2` and `whatsapp_alt`. Check for a tenant match *before* creating an enquiry | S |
| 5 | **A tenant giving notice on WhatsApp is dropped.** "renew / leaving / vacating / extend / staying" only writes a log line, with no reply and no notification. Under the lease's FORM OF NOTICE clause (`lease-pdf.ts:352`), a WhatsApp message with a read receipt is *valid formal notice*, so this silently loses a legal event. | `whatsapp-webhook.ts:564` | Send a tier-1 notification and a neutral reply now; add a notices record later (§6.5) | S |
| 6 | **Rent receipt numbers repeat.** The number is `COUNT(*)` of *all* rent periods (no +1, no year filter), and the column isn't unique. Every payment recorded between two schedule generations gets the same number. Receipts are the tenant's proof of payment under the lease. | `rent-schedule.ts:73-76`; no UNIQUE in migration `017` | Use a PG sequence per receipt type plus a UNIQUE index. Move deposit receipts (`deposits.ts:82`) and ticket refs (`whatsapp-webhook.ts:511`) to sequences too, since both race on `COUNT(*)+1` | S |
| 7 | **Tenants who are already late get "due in 5 days" every day, at 3 a.m.** The D-5 batch has no lower date bound, includes `LATE` periods and re-sends every 23 h. The approved copy says the rent "is due in 5 days", so a tenant 30 days late gets that message every morning. The tenant-facing crons run between 03:00 and 05:00 TT. | `rent-schedule.ts:329-334`; crontab 07:00/08:00/09:00 UTC (`docs/ops-scripts.md`) | Send D-5 once and let D-1, D+1 and escalation do their jobs. Move tenant-facing crons to 08:00–09:00 TT | S |
| 8 | **Deleting a lease destroys its money history.** The 🗑 on each lease row has no guards. It deletes `prop_rent_payments`, and `ON DELETE CASCADE` takes every rent period (including paid periods, receipts and OCR slips), bank matches and renewal notices. There is no *Edit* lease, so deleting and recreating is the only way to fix a typo. | `properties.ts:918-965`; FKs in migrations `017`, `021`, `059`; button `PropertiesPanel.tsx:2672` | Block delete once any period is PAID or PARTIAL, or once the lease has been sent for signature. Add PATCH for unsigned leases and **Terminate** for signed ones | M |

> **Fix status (2026-11-25: code + tests, deployed the same day, commit `eed13c7`).**
> - **Fixed:** all eight rows above. Each fix is described in `docs/CHANGELOG.md` under 2026-11-25.
>   - Bug #7: the code change is deployed, and the tenant crons were moved to 08:00–09:00 TT on the VM the same day (`docs/ops-scripts.md`).
>   - Bug #8 also added **Edit lease** (unsigned leases) and **End lease** (a past move-out). Blocking delete would otherwise have left no way to correct a lease or to mark a unit vacant.
> - **Fixed in the same pass:**
>   - the financial summary (below);
>   - property delete, which counted the dropped `prop_maintenance_requests` and `prop_insurance` tables;
>   - the lease-row "Refund deposit", which never worked — it set a nonexistent column. It is now retired (410), and the button opens Money → Deposits;
>   - month-to-month leases getting zero rent periods (§3.9).
> - **Smaller items below, fixed later the same day:**
>   - Receipts escape every stored value.
>   - LATE is a sweep (`markLatePeriods`), no longer a side effect of the D+1 send. It still means "past the due date", as before; the grace days belong to the late fee, which is not charged yet (§4.2).
>   - D+7 / D+14 escalations catch up within 7 days, once per month, and never while a payment slip waits for review.
>   - Record payment is idempotent: same payment = replay, nothing re-sent; PAID or WAIVED = 409.
>   - The receipt date printed as a JS Date string, and the same thing affected four tenant WhatsApp texts. Both are fixed.
>   - Two UI gaps: the Rent payment dialog showed no errors, and every delete dialog in the app read "[object Object]". Both are fixed.
> - **Still open from this list:** nothing. `rent-arrears-escalation.sh` is installed (`30 9 * * *`, checked 2026-11-25).
> - **Found while fixing:**
>   - A lease with no unit (a whole-property lease) can't get a rent schedule at all, because `prop_rent_schedule.unit_id` is `NOT NULL`. Added to §3.9.
>   - A PARTIAL month past due stays PARTIAL, so it is never escalated. A tenant who pays part of the rent avoids the D+7/D+14 notices. This belongs to the ledger work (§4.2).
>   - The `rls-isolation` test still exercises the dropped `prop_insurance` table, so the jag_properties isolation tests don't run cleanly.

**Smaller, same pass:**

- **The property financial summary errors on every call.** It reads `prop_maintenance_requests`,
  which migration 036 dropped (`properties.ts:1083`). Its rent figure also reads the deprecated
  `prop_rent_payments` (`:1078`), so even when fixed it would show almost no rent recorded in Money → Rent. It is used by property
  detail (`PropertiesPanel.tsx:2411`).
- **Receipts put names into the HTML unescaped** (`rent-schedule.ts:714`, `deposits.ts:294`). They open as a blob in a
  tab opened by the app (`api/client.ts:75`). A name containing a `<script>` tag, typed on the public
  application form, would therefore run inside the app's origin. Escape `& < > " '`.
- **"Late" status depends on a WhatsApp send succeeding.** A period only becomes `LATE` inside the same `try` as
  a successful D+1 send. It also needs a phone on file and only happens on the exact day (`rent-schedule.ts:446-476`).
  The D+7 and D+14 escalations also match one exact date (`:509`). One failed send or one missed cron run, and the period
  never shows as late or gets escalated. Make the status a separate sweep (`due_date + grace < today`)
  and change the escalations to `>=` with their dedupe flags.
- **Record payment accepts an idempotency key but never stores it** (`rent-schedule.ts:84-107`), so
  the 409 branch can never run and a double tap re-sends the receipt. It also accepts a payment on a period that is
  already PAID or WAIVED.
- **`rent-arrears-escalation.sh` is not in the crontab table** in `docs/ops-scripts.md`. Check
  that it's actually installed on the VM.

---

## 3. The lifecycle, step by step

Each step covers what works, what's wrong, and what to do.

### 3.1 Listing & advertising

**Works:** listing content (photos, description, rent, utilities), the Gemini rent suggestion, the public
booking page, the `list-property` flyer skill, and Units readiness scoring, which correctly refuses
to score the utilities booleans because their stored values can't be trusted.

**Wrong:**
- Nothing ever un-advertises a let unit. Creating a lease sets `is_rented` but leaves
  `listing_status = 'LISTED'`, so `/book/<slug>` keeps taking requests and the WhatsApp bot keeps
  replying "Yes, it's available" (`whatsapp-webhook.ts:582`). No code anywhere writes `OCCUPIED`.
- Completing an EXIT handover relists the unit automatically (`handover.ts:206`), even if it needs repairs, while
  `is_rented` stays true.
- The spec's Facebook Marketplace API auto-post can't work, because listings have to be posted from a personal profile.
  The manual skill is the right answer.

**Do:** give each unit one status (§4.3). Add a **vacancy cost** figure to the Units panel (days vacant ×
asking rent) so the listing backlog is ranked by money lost.

### 3.2 Enquiry & the WhatsApp bot

**Works:** last-7 phone key, merge-on-POST, manual merge, availability auto-reply, the list picker when
several units are listed, and button intents.

**Wrong:**
- Step 1 files *every* sender as an enquiry before checking whether they're a tenant
  (`whatsapp-webhook.ts:365-392`). A tenant with no open enquiry becomes a NEW_LEAD in Leasing.
- Tenant detection uses an exact match (bug #4) and ignores `phone2` and `whatsapp_alt`.
- Notice-to-vacate keywords are dropped (bug #5).
- Enquiries never reach `CONVERTED` because no code writes it, so the pipeline never closes when a
  prospect becomes a tenant.
- Maintenance tickets created from WhatsApp carry no `tenant_id`, `lease_id` or `property_id`
  (`whatsapp-webhook.ts:520`), so they don't appear on Tenant 360. This is the eighth instance of the
  soft-link pattern in `docs/rules/properties.md`.
- *(Found 2026-11-26.)* The webhook checks the signature only when the `X-Hub-Signature-256` header is present
  (`whatsapp-webhook.ts`), so an unsigned POST is processed as a real inbound message.

**Do:** check "is this a tenant?" first, using last-7 matching across every tenant phone column and covering active *or*
upcoming leases. Send tenants to a branch that never touches the enquiry table.
`create-tenant` should set the enquiry to `CONVERTED` and store its `tenant_id`.

### 3.3 Screening gate & viewing

**Works:** screening answers come before any slot is offered. Also the single-use schedule token, Google Calendar
free/busy, reminders, and the off-platform "Log viewing" that pre-stamps the automation timestamps.

**Wrong:**
- The booking POST trusts `slot_start` (`viewings.ts:574`). It doesn't re-check free/busy or
  existing viewings, and doesn't check that the slot is in the future or within working hours. Two approved prospects who
  loaded the page at the same moment can book the same slot.
- The prospect has no self-service reschedule or cancel link.
- Each prospect needs three owner decisions: screening, application and approval. With most units vacant,
  Robert's time is the bottleneck.

**Do:** re-validate the slot on the server. Consider **auto-approving screening** when the answers meet the
unit's criteria (for example, income ≥ 3× rent, move-in within 30 days, occupants within the limit, pets policy) and
only queueing the exceptions. Optionally, add open-house slots (several prospects in one 30-minute window).

### 3.4 Application & decision

**Works:** a complete public form with required documents, a PDF form for people without WhatsApp,
owner-entered applications with the Enter Once fields, the `notify_applicant` opt-out, and delete with guards.

**Wrong:**
- `create-tenant` doesn't check `app.tenant_id` (`applications.ts:427`), so a second click creates a
  duplicate tenant with duplicate documents. It doesn't dedupe against existing tenants by phone either; the
  session-52 handoff notes three tenant rows that already share one number.
- `/decide` can re-decide an application that was already decided, and re-messages the applicant.
- Approving one applicant leaves the others for the same unit pending and still receiving automations, and the listing stays live.
- There is no affordability aid at decision time. Income and rent are both on file, but rent ÷ income isn't shown.
- The form is missing questions the market asks: desired move-in date, intended term, pets, vehicles/parking, current
  rent, and reason for moving.
- The public form sends document `object_key`s that the server trusts without checking (`public-apply.ts:170`). They aren't
  checked against the enquiry's own prefix, and `DELETE` on an application then deletes whatever objects they point to. No
  `/public/*` route is rate-limited.
- Rejected applicants' ID scans and payslips are kept indefinitely.

**Do:** guard and dedupe `create-tenant`. Lock a decision once made, with an explicit "reopen". On approval,
offer one action: "mark the unit reserved and decline the others (with or without WhatsApp)". Show
rent-to-income. Add the missing questions. Enforce the key prefix. Set a retention rule: purge the
documents of REJECTED and WITHDRAWN applications after 90 days.

### 3.5 Tenant record (Tenant 360)

**Works:** the master-detail layout, a derived timeline that keeps UNKNOWN separate from PENDING, and every record type
can now be linked to a tenant.

**Wrong:** rent periods copy the tenant's name and phone when they are generated. Editing the tenant's phone
(`tenants-mortgage.ts:184`) doesn't update them, so reminders and receipts keep going to the old
number. The Messages tab shows none of the automated messages (§6.5).

**Do:** read phone and name from the tenant at send time, or propagate the change on PATCH.

### 3.6 Deposit

**Works:** a deposit can be taken before a lease exists, links to the application and tenant, and gets a receipt.

**Wrong:**
- Bugs #1 and #2.
- There are two deposit systems: `prop_deposits` (Money → Deposits) **and** `prop_lease_agreements.deposit_*`
  with its own "Refund deposit" button on the lease row (`properties.ts:1153`). A refund can be
  recorded in one while the other still says HELD.
- The refund promise is inconsistent. The receipt says 30 days, the reconciliation WhatsApp defaults to "within 14 days"
  (`deposits.ts:240`), and the lease says 30 days with an itemised statement (`lease-pdf.ts:276`).
- Deposits aren't posted to the books as a liability (§6.2).

**Do:** keep one deposit system (`prop_deposits`) and retire the lease-row refund under STD-13. Use 30 days everywhere.

### 3.7 Lease creation & signing

**Works:** an Enter Once PDF built from tenant, unit and property data, attorney-approved clause text, Documenso
plus the wet-sign path, the signed-copy link, and a proration helper shared with the payment request.

**Wrong:**
- Leases are created `ACTIVE` (`properties.ts:616`). There is no draft, no edit and no terminate. No code ever sets `TERMINATED`,
  and only a renewal sets `EXPIRED`. Unsigned leases count as occupied.
- The rent schedule isn't generated automatically, although the spec said it would be on activation. The manual
  button exists only because of that.
- `send-for-signing` sends the move-in payment request (deposit + first rent) at the same moment as
  the signing link, without checking `prop_deposits`. A tenant who paid the deposit at approval is asked
  for it again (`properties.ts:882`).
- Each re-send creates a new Documenso document while the old link stays
  signable. `lib/documenso.ts` has no void function.
- The PDF ignores `lease_type`. A COMMERCIAL or SHORT_TERM lease gets the residential agreement
  ("strictly private residence"), and "unfurnished" is hardcoded.
- The Rent Restriction clause states that the rent exceeds TT$1,500 (`lease-pdf.ts:291`), but nothing checks
  that it does.
- The landlord bank account, DP number, email and WhatsApp number are hardcoded in `lease-pdf.ts:12-19`,
  while reminders and the OCR payee check read env (`lib/payment-config.ts`). If the account changes, signed
  leases and reminders disagree, and the OCR check would flag tenants who pay as their lease tells them.

**Do:**
- Give the lease a lifecycle (§4.1).
- The payment request should cover the deposit still owed (read from `prop_deposits`) plus first rent, and go out after the tenant signs.
- Void the previous Documenso document on re-send.
- Refuse non-residential lease types until there's a template for them.
- Warn when the rent is at or below TT$1,500.
- Keep one landlord profile (env or a table) for the PDF, the reminders and the OCR check.

### 3.8 Move-in (handover)

**Works:** ENTRY and EXIT checklists, condition items, keys and remotes, meter readings, and a signable condition report.

**Wrong:**
- Bug #3.
- **There are no photos.** The schema has `photo_urls` per item and per checklist, but the Handover panel has no
  upload at all. Photos are what win a deposit dispute; TurboTenant and RentRedi lead with photo
  inspections.
- `tec_account_number`, `wasa_account_number`, `keys_issued` and `gate_remotes_issued` can't be edited
  after creation because they're missing from `PatchHandoverSchema` (`handover.ts:67`). Apt C1's crossed meter fields can't be fixed in the UI.
- The signable report dates the inspection with the row's `created_at`, which is the day it was drafted
  (`handover.ts:297`). The rules file already warns about exactly this defect.
- *(Found 2026-11-26.)* Nothing ever sets `completed_at`: no screen sends it, and the Documenso completion doesn't set
  it. So the ENTRY welcome pack has never gone out, and Tenant 360 never shows a handover as done.

**Do:** add camera upload per item, reusing `lib/imageCompress.ts` and the listing photo pipeline. Make all fields
patchable. Date the report with `completed_at` or an explicit inspection date. Add a **Move-in day** screen
with the deposit balance, first rent, checklist sign-off and welcome in one place; that matches how move-in day actually runs.

### 3.9 Rent collection & receipts

**Works:** proration, WhatsApp slip OCR with a payee check and owner confirmation, Quick Rent, the D-1 reminder with
bank details, and reconciliation candidates from bank feeds.

**Wrong** (in addition to bugs #6 and #7 and the smaller items in §2):
- **There is no ledger.** A second payment overwrites the first: amount, date, method, reference and receipt
  number. Overpayments are lost, a PARTIAL period can't be waived or written off (`rent-schedule.ts:686`), and there is no
  tenant balance or statement.
- **Late fees are never charged.** The lease says the penalty "shall be applied automatically on the day immediately
  following the grace period", but no code ever writes `late_fee_applied` or `late_fee_amount_ttd`. The messages quote a
  hardcoded 5% (`rent-schedule.ts:114`, `:456`, `:523`) instead of the lease's own `late_fee_type` and `late_fee_value`,
  and the D+1 message quotes it while the tenant is still inside the 4-day grace period.
- **Month-to-month leases** (no end date, which both the form and the template allow) get **zero** rent periods.
  `new Date(null)` is 1970, so the loop never runs, and the UI then reports the lease as "already fully scheduled"
  (`rent-schedule.ts:218`).
- There's no way to change the rent mid-lease or to correct a period.
- *(Found 2026-11-25.)* A lease with no unit (a whole-property lease, which the lease form allows) can't get a rent
  schedule at all. `prop_rent_schedule.unit_id` is `NOT NULL`, so generating one fails. Either require a unit, or relax
  the column (expand-only) and carry `property_id` instead.
- **Reconciliation only links, and only against *unpaid* periods** (see the header of `rent-reconciliation.ts`). A matched
  period stays LATE and keeps getting reminders. A period already recorded as PAID can't be matched, so the check can't
  catch a convincing fake slip, which is the main reason to cross-check against the bank.
- **Two rent systems are still live.** Property detail → Record Payment writes `prop_rent_payments`
  (`PropertiesPanel.tsx:437`), and the **Dashboard arrears card reads that table** (`properties.ts:307`,
  `Dashboard.tsx:36`). The card therefore can't see rent recorded in Money → Rent. The WiPay webhook also writes the
  old table.

**Do:** build a tenant ledger (§4.2) and finish Phase 4 (§4.4). Reconcile against PAID periods to verify them, and offer
"record payment" on unpaid ones. Roll month-to-month schedules forward each month.

### 3.10 Arrears & formal notices

**Works:** the D+7 formal demand and D+14 legal notice go through an approval queue, so nothing legal goes out unreviewed.

**Wrong:**
- The triggers fire on one exact date only (§2).
- Neither the escalations nor the rent reminders check the lease status, so periods left on an ended
  lease keep messaging the ex-tenant.
- **There is no proof of service.** Template sends (reminders, receipts, demands, legal notices, approvals) are never
  written to `prop_whatsapp_messages`, so Meta's delivery and read receipts have no row to attach to. The lease's
  FORM OF NOTICE clause (d) requires a read receipt that is "obtained and retained by the sender".

**Do:** see §6.5.

### 3.11 Renewal

**Wrong.** This whole step is unreachable today:
- Nothing creates `prop_renewal_notices`. The cron only processes rows that already exist (`renewals.ts:75`), the UI
  has no create button, and `POST /renewals` stamps `d60_sent_at = NOW()` without sending anything.
  The D-60/D-30/D-14 sequence and the Renewals tab have never had any input.
- Processing a renewal (`renewals.ts:192`) creates a lease that copies only the tenant, unit and property plus the new
  dates and rent. **The deposit becomes 0 and the due day becomes 1.** No agreement is generated or sent for signature, and nothing checks for overlap,
  so two leases can bill the same month. The old lease is marked EXPIRED immediately, even 60 days before it ends.
- The server requires `new_end_date`, but the UI type makes it optional, so a month-to-month renewal fails.
- Vacate records a date and sends a WhatsApp. It doesn't end the lease, stop rent after the date, create the
  EXIT checklist or start the deposit return.

**Do:**
- Have the cron create the notice at **D-90**. The lease lets the tenant ask for renewal 1–3 months out
  (`lease-pdf.ts:326`) and requires 2 months' notice of a rent increase (`:330`).
- "Offer renewal" creates a DRAFT lease pre-filled with every term of the old one plus a rent-increase field,
  and sends it for signature.
- Once the new lease is signed, the old one ends on its own end date and the new schedule starts the next day.
- "Vacating" sets the end date, voids the periods after it, creates the EXIT checklist, and marks the
  unit NOTICE so it can be pre-marketed.

### 3.12 Move-out & deposit return

**Wrong:**
- The exit↔entry comparison matches on `lease_id` (`handover.ts:351`). It fails when the entry checklist was
  drafted before the lease existed, which is the normal workflow, or after a renewal, which creates a new lease id.
- Deductions are one number plus free text, and unpaid rent isn't offered as a deduction.
- The lease's TT$300-per-set key charge doesn't flow from the keys-returned count.
- No refund due date is tracked against the lease's 30 days.

**Do:** match on tenant + unit. Add a deposit disposition screen: deposit held, minus itemised deductions (damage lines
from the exit comparison, unpaid rent from the ledger, keys), equals the refund. Set the due date to the end date + 30 days. The screen produces the
itemised statement the lease promises and queues it through Approvals.

---

## 4. Structural changes (the four that matter)

### 4.1 A lease lifecycle

> **Status (2026-11-25):** built and tested as Phase A, not deployed. See `docs/CHANGELOG.md`.
> - **Robert's decisions:**
>   - An e-signature or an uploaded wet-signed scan both count as signed.
>   - Rent months are created by the move-in payment (deposit + first month) on the signed lease, as calendar months from the start month.
> - **Differences from the sketch above:**
>   - Signing is tracked by `signature_status`, so there is no separate SENT_FOR_SIGNATURE stage.
>   - ACTIVE is reached by the move-in payment plus the start date, not by signature alone.

`DRAFT → SENT_FOR_SIGNATURE → SIGNED → ACTIVE → NOTICE → ENDED (EXPIRED | TERMINATED)`, with
`HOLDING_OVER` treated as month-to-month. Each transition drives a side effect that is manual or missing today:

- **SIGNED:** generate the schedule (or at the first payment, if Robert prefers the move-in-day rule).
- **ACTIVE:** flip occupancy.
- **NOTICE:** create the EXIT checklist.
- **ENDED:** stop reminders and void future periods.

Draft leases are editable. A signed lease is amended by a new version, not edited in place.

STD-13: widen the status CHECK (expand only) and backfill. ACTIVE + SIGNED stays ACTIVE. ACTIVE + UNSIGNED becomes DRAFT or
OUT_FOR_SIGNATURE.

### 4.2 A tenant ledger

The ledger holds charges (rent, late fee, key charge, utility recharge) and payments, each payment with its own receipt number, idempotency
key and slip, allocated to periods. A period's status is derived from its balance.

This gives partial payments that add up, overpayments carried forward, write-offs, tenant statements, automatic late fees
that match the lease, and a clean "gross rent collected in Q4" figure (§6.1).

STD-13: add a new payments-lines table, dual-write from `recordRentPayment()`, backfill one line per existing PAID or PARTIAL
period, then switch reads.

### 4.3 One unit status

> **Status (2026-11-26):** built and tested as Phase B, not deployed (`lib/unit-status.ts`; see `docs/CHANGELOG.md`).
> - RESERVED comes from a DRAFT lease only. A deposit or an approval doesn't reserve a unit yet: §3.4's "mark the unit
>   reserved and decline the others" is still to do.
> - Completing an EXIT checklist no longer relists the unit (§3.1).

Derive it from the lease and the listing:
`VACANT (not ready) → LISTED → RESERVED (approved/deposit) → LET (signed, not started) → OCCUPIED → NOTICE → VACANT`.

The booking page and the bot advertise LISTED units, plus NOTICE units if pre-marketing. This replaces the drift between
`is_rented` and `listing_status`.

### 4.4 Finish the rent/deposit consolidation (Phase 4)

1. Retire property-detail Record Payment and the lease-row Refund Deposit.
2. Point the Dashboard arrears card and the financial summary at the schedule/ledger, and move the WiPay webhook over.
3. Contract `prop_rent_payments` and the `deposit_*` lease columns.
4. Remove the dead pieces: `send-lease-signed` (a no-op) and the `docuseal_*` columns.

---

## 5. Simplify

- **Make the lease the hub.** Lease actions are currently split across property detail → Leases (sign, schedule,
  upload, refund, delete), the read-only flat Leases tab, and Tenant 360. Replace them with one lease page that has a status header and a
  single **next step** button: "Send for signature" → "Record move-in payment" → "Complete handover" →
  "Active". DoorLoop calls this a lease funnel. It also removes the Generate Rent Schedule button.
- **Move-in day on one screen** (§3.8).
- **Fewer automated messages, at sensible hours.** There are about 30 templates for about 25 units, and each one is a point of failure
  (parameter-count mismatches have turned up more than once). Use one reminder before the due date, one after the grace period, then the
  approval queue. Send nothing before 08:00 TT.
- **Retire the duplicate paths** (§4.4).
- **Auto-approve screening** within criteria (§3.3).

---

## 6. What we didn't consider

### 6.1 Landlord Business Surcharge (new, in force 1 Jan 2026)

The IRD FAQ sets out the terms:
- **Rates:** 2.5% of gross quarterly rental income up to TT$20,000, and 3.5% above that.
- **Due dates:** quarterly, on **31 Mar, 30 Jun, 30 Sep and 31 Dec**.
- **Late payment:** an extra 5%, plus 15% a year interest.
- **Credit:** creditable against final income tax.
- **Registration:** every landlord had to register, with a TT$2,500 fee. The FAQ gives 30 May 2026 as the deadline; the Ministry
  later extended it to 30 Jun 2026.

The lease template already cites the surcharge. The platform can't produce "gross rent collected this quarter"
reliably while rent is split across two tables and partial payments overwrite each other.

- **Now:** confirm that registration was done, and work out Q4 by hand from bank credits if needed. It's due 31 Dec 2026.
- **Build:** a quarterly surcharge report (rent collected per property and tenant, with receipt numbers), a Needs-you item 14 days
  before each due date, and a record of each payment made. This depends on §4.2.

### 6.2 Rent never reaches the books

No rent payment, deposit or refund posts anything to Finance: no GL entry, no `fin_transactions`, no outbox
event. A grep finds none in `routes/properties`, `lib`, `routes/finance` or the event dispatcher, and there are no
triggers in the `jag_properties` migrations. Finance P&L, net worth and the year-end tax return see no rental income unless it's
entered twice, which breaks Golden Rule 1. The spec required deposits to be booked as a "Security Deposits Held" liability
and late fees as income.

**Build:**
- One journal entry per payment: Dr bank / Cr rental income, posted to Robert personally as the owner entity, per the landlord-identity rule.
- Deposit → liability; refund → reversal.
- Each posting carries the payment's idempotency key and writes a `pending_events` row in the same transaction.

### 6.3 Stamp duty on tenancy agreements

The Stamp Duty Act (Chap. 76:01) has a section on leases. Whether 1–2 year residential agreements must be stamped, at
what rate and by when, and what happens to an unstamped agreement in a dispute, are questions for the attorney. If they must be stamped,
add a "stamped on / BIR reference" field to the lease and a Needs-you item.

### 6.4 Are e-signed leases enforceable?

Section 6 of the Electronic Transactions Act 2011 keeps laws on property conveyancing (and wills, trusts and powers of
attorney) outside its writing and signature rules. The Act was also only partly proclaimed, in 2012. Whether a residential
tenancy agreement falls inside that exclusion is a question for the attorney. Until it's answered, treat the wet-signed copy as the one that would go
to court. Documenso is still fine as the convenience path.

### 6.5 Proof of service and message history

The lease makes WhatsApp a valid channel for formal notice *if* the read receipt is retained. Today only inbox
replies and manual sends are logged, and automated template sends aren't. That means there's no proof for demands or legal
notices, and Tenant 360 → Messages doesn't show what the tenant was told.

**Build:**
- Log every send centrally in `lib/whatsapp.ts` (`sendTemplate`) with the Meta message id, the template, and the related
  lease, period or notice.
- Add a **notices register** (type, served on, method, delivery and read time, PDF) for rent-increase notices, demands, notices
  to quit, and tenants' notices to vacate.

### 6.6 Applicant data

The system holds ID scans, payslips, dates of birth and national ID numbers for everyone who has ever applied, with no end date. The Data Protection
Act 2011 is only partly in force, but this is a liability either way. Add a retention rule and a consent line on the form.

### 6.7 A tenant page

Every product in the benchmark has a tenant portal. A full portal is overkill here, but a tokenised link (the same
pattern as the signed-copy token) could show balance, receipts, the lease PDF and payment details, with "report a problem
with a photo". That would cut a lot of WhatsApp back-and-forth.

### 6.8 Online payment (optional)

The WiPay proof of concept and webhook exist, but no payment link is ever sent and the webhook writes the deprecated table. Most T&T
tenants pay by online transfer, so this matters less than the ledger and reconciliation.

---

## 7. Benchmark

The comparison uses the TurboTenant, Buildium, RentRedi and DoorLoop feature pages as of November 2026. These are marketing pages, so silence
doesn't prove a product lacks something. "Table stakes" means the feature appears on 3 or more of the four.

| Capability | Market | JAG |
|---|---|---|
| Showing scheduling | Table stakes | ✅ ahead — screening gate + Google Calendar |
| Online application | Table stakes | ✅ |
| Lease templates + e-sign | Table stakes | ✅ plus the wet-sign path |
| Amend / edit a lease | not stated | ❌ delete only |
| Condition reports with photos | TurboTenant (move-in + move-out) | ⚠️ checklist, no photos |
| Automatic late fees | TurboTenant, RentRedi | ❌ promised in the lease, never charged |
| Receipts | TurboTenant | ⚠️ numbers repeat |
| Tenant ledger / balances | standard in full property-management suites | ❌ |
| Renewals | RentRedi, DoorLoop | ❌ unreachable |
| Move-out + deposit disposition | TurboTenant | ⚠️ disconnected |
| Online rent + autopay | Table stakes | ❌ bank transfer + WhatsApp slip OCR (a sensible T&T substitute) |
| Tenant portal + maintenance requests | Table stakes | ⚠️ WhatsApp only |
| Accounting integration | Table stakes | ❌ rent not posted |
| Listing syndication | Table stakes | n/a in T&T: Facebook, posted from a personal profile, via the skill |
| Credit/criminal screening | Table stakes (US bureaus) | references, job letter, payslips |

**Where JAG is ahead:** WhatsApp-native throughout, slip OCR with payee verification, screening before the
viewing, and a T&T-specific, attorney-approved lease filled from data already on file.

---

## 8. Recommended order

1. **This week:** the §2 bugs. All are small except #8, so one session should cover them.
2. **Before 31 Dec:** surcharge Q4 by hand, and confirm registration.
3. **Next:** lease lifecycle, unit status, renewals and vacate (§4.1, §4.3, §3.11). Two to three sessions.
4. **Then:** ledger, GL posting, surcharge report and the Phase 4 contract (§4.2, §6.2, §6.1, §4.4). Two to three sessions.
5. **Then:** handover photos, the move-in screen, the message log and notices register, retention, and the tenant page.

Decisions only Robert can make before step 3:
- Generate the schedule at signature, or on move-in day when the deposit and first rent are paid?
- Auto-approve screening within criteria, yes or no?
- Should a 1–2 year lease ever go out e-sign-only (§6.4)?

---

## 9. Questions for the attorney

1. Must 1–2 year residential tenancy agreements be stamped? If so, at what rate, by when, and what happens if one isn't?
2. Is an e-signed tenancy agreement enforceable given section 6 of the Electronic Transactions Act 2011?
3. Is a formal demand or notice sent by WhatsApp, with the read receipt kept, good service for distress and
   ejectment, as the lease's FORM OF NOTICE clause assumes?
4. Are the Rent Restriction thresholds in the lease (TT$1,500 / TT$1,000) still current, and what applies to
   a unit let at or below them?
5. The lease makes a holding-over tenant a tenant at will. What notice ends that?
6. How long may applicant documents (ID scans, payslips) be kept?

---

## Sources

- IRD — Landlord Business Surcharge FAQs: <https://www.ird.gov.tt/landlord-business-surcharge/faqs>
- Ministry of Finance — surcharge registration deadline extended to 30 June 2026:
  <https://www.finance.gov.tt/wp-content/uploads/2026/05/Media-Release-Landlord-Business-Surcharge-Registration-Deadline-Extended-to-June-30th-2026-Following-Public-Engagement-2.pdf>
- PwC — Finance Act 2025 tax alert: <https://www.pwc.com/tt/en/publications/assets/tax-news-alert-finance-act-2025-january-2026.pdf>
- Electronic Transactions Act 2011 (Act No. 6 of 2011):
  <https://news.gov.tt/archive/E-Gazette/Gazette%202011/Acts/Act%20No.%206%20of%202011.pdf>;
  partial proclamation: <https://www.guardian.co.tt/article-6.2.436613.3c59d7b94c>
- Stamp duty: <https://www.finance.gov.tt/services/income-tax/paying-stamp-duty/>;
  overview: <https://www.jarniascyril.com/?p=11485>
- Feature pages: TurboTenant <https://www.turbotenant.com/features/> · Buildium
  <https://www.buildium.com/features/leasing/> · RentRedi <https://rentredi.com/features/> · DoorLoop
  <https://www.doorloop.com/features/leasing>
