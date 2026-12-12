# Leasing flow audit — how the six Leasing tabs hand over (2026-12-11)

> Robert: "Enquiries, viewings, applications, leases, handover, renewals … seem a bit disjointed and don't properly
> connect and hand over efficiently. Audit all that is already designed and make everything more efficient."
>
> **Builds on** `docs/leasing-audit-2026-11.md` (24 Nov). Its eight live bugs were fixed on 25 Nov. Lease stages
> (DRAFT → SIGNED → ACTIVE → NOTICE …) and one unit status went live on 10 Dec. This audit looks only at the
> **hand-offs between stages and the screens**, not at rent, the ledger or deposits.
>
> **Method:** read the six screens (`jag-web/src/components/properties/*`) and their API routes. Read-only
> production counts on 2026-12-11 (totals only, no personal data, inside a `READ ONLY` transaction that was rolled back).
> Nothing was changed. **Phase 1 of §4 was built the same day — see §4a.**

---

## 1. Verdict

The pieces exist and the data model is now sound. The problem is that **each tab is its own island**:

- **Every tab is a separate list of a different kind of record** (enquiry, viewing, application, lease, checklist, renewal
  notice). Nothing shows one prospect's whole journey, so you carry the thread in your head and re-pick the property,
  unit and person at each step.
- **The hand-offs that need you are manual, and some are hidden.** Approving an applicant takes three separate steps on
  three screens: approve, then Create Tenant, then Add Lease, which lives under Portfolio → Properties → the property.
  The move-in checklist is started by hand. No renewal is ever started at all.
- **Nothing tidies up.** Old enquiries never close, so the lists fill with dead leads and the live ones are hard to see.

The front of the funnel (WhatsApp enquiry → screening → booking → reminders → application link) is mostly **automated
and works**. The friction is from "approved" onwards, and in the lists themselves.

## 2. What the live data shows (2026-12-11)

| Stage | Count | What it tells us |
|---|---|---|
| Enquiries `NEW_LEAD` | 18 | Last contact 17–146 days ago. No-one is working most of these; they're clutter. |
| Enquiries `VIEWING_SCHEDULED` | 3 | Last contact 147–158 days ago, and **no future viewings exist**. Stuck since July. |
| Enquiries `APPLICATION_SENT` | 4 | Link sent 130–147 days ago, never used. |
| Enquiries `APPROVED` / `APPLICATION_RECEIVED` / `VIEWED` | 2 / 2 / 1 | |
| Viewings | 13 | All in the past (7 completed, 5 cancelled, 1 rescheduled). |
| Applications | 2 | Both APPROVED; **one never got a tenant record** (approved 145 days ago). |
| Leases | 1 | ACTIVE. |
| Renewal notices | **0** | Nothing has ever created one (§3.6). |
| Handover checklists | 1 ENTRY | **Not completed and not linked to a lease.** |
| Tenants | **24** | **Only 1 has a lease.** 23 were loaded in June 2026 with no lease or unit. |
| Units | 25 | 1 rented, 1 listed. JAG treats the other 24 as vacant. |

> **Question for Robert — the 23 tenants without a lease.** If they are current tenants, JAG can't see them as
> occupants, so rent reminders, renewals, move-out and unit status never apply to them. That is the biggest single reason
> the tabs feel disconnected: most of the people they should be handling aren't in the flow. If they're past or
> prospective tenants, they need marking as such (§4, item 10).

## 3. Stage by stage: the hand-off gaps

### 3.1 Enquiries → Viewings
- **Works:** WhatsApp enquiry, screening questions, your Approve/Decline, the booking link, the reminders.
- **Gaps:**
  - The Viewings tab shows **no link back to the prospect's conversation**. You can't jump from a viewing to the chat.
  - Viewings has no "Book / log a viewing" button. Logging one you did lives on the Enquiries tab (`ManualIntakeActions`).
  - **Stale enquiries never close.** Nothing moves a lead to WITHDRAWN after weeks of silence. 25 of the 33 open
    enquiries haven't been contacted for over two weeks.

### 3.2 Viewings → Applications
- **Works:** after a viewing is marked Completed, the hourly cron sends the application link.
- **Gaps:**
  - Applications don't show the viewing, or link to the enquiry chat.
  - Nothing chases an application link that was sent and never used (4 enquiries, 130+ days).

### 3.3 Applications → Tenant → Lease (the worst hand-off)
Today: **Approve** (Applications) → **Create Tenant Record** (Applications, separate button) → leave Leasing → Portfolio →
Properties → open the property → **Add Lease** → re-pick tenant and unit → type rent and deposit.
- **Create Tenant isn't guarded.** A second click makes a **duplicate tenant** with duplicate documents. It doesn't check
  for an existing tenant with the same phone (`applications.ts` create-tenant; still open from the November audit §3.4).
- **The enquiry never reaches CONVERTED.** No code writes it, so a prospect who became a tenant still shows as APPROVED.
- **A decision can be changed silently and re-messages the applicant** (no lock on `/decide`).
- **Approving one applicant leaves the others for that unit pending**, still getting automated messages.
- **Add Lease guesses the tenant** by picking whoever was created most recently (`PropertiesPanel.tsx` AddLeaseModal),
  and doesn't take the unit, rent or move-in date from the application. **The lease has no `application_id`**, so the
  trail from enquiry to lease breaks here.
- **The Leases tab under Leasing is read-only.** It says "open its property under Portfolio → Properties → Leases".

### 3.4 Lease → Handover (move-in)
- **Works:** signing (e-sign or wet-sign upload) makes the lease SIGNED; Record move-in payment makes it ACTIVE.
- **Gaps:**
  - **The move-in (ENTRY) checklist isn't created when the lease is signed.** The move-out one *is* drafted
    automatically when notice is recorded, so the two halves behave differently.
  - The Handover tab starts empty: you pick property and unit before you see anything. It doesn't list "move-ins coming up".
  - The one live ENTRY checklist isn't linked to the lease, so move-out comparison and Tenant 360 can't find it.

### 3.5 Handover → Tenancy
- Mark complete sends the welcome pack (fixed 9 Dec). No further gap in the hand-off itself; photos are still missing
  (November audit §3.8).

### 3.6 Renewals
- **The tab can never fill.** A renewal notice is only created by a manual API call that no screen makes; the D-60/30/14
  reminder cron only processes notices that already exist. **0 notices have ever existed.**
- "Process Renewal" now makes a DRAFT renewal lease (fixed 10 Dec). But its screen still says "rent schedule generated
  automatically", which is no longer true, and it doesn't take you to the draft to send it for signing.
- "Process Vacate" puts the lease on NOTICE and drafts the move-out checklist (good), but neither screen links to the other.

## 4. The fix: one pipeline, with each step handing over to the next

Ordered by value for effort. Items 1–7 are one working session (**Phase 1**); 8–9 are about two (**Phase 2**).

**Phase 1 — make each hand-off one tap, and stop the clutter**

1. **Approve & set up lease (one action on the application).** Create the tenant, or reuse an existing one with the same
   phone (a second click returns the same tenant, so no duplicates). Mark the enquiry CONVERTED. Optionally decline the
   other open applicants for that unit, with or without WhatsApp. Create a **DRAFT lease pre-filled** from the application:
   unit, asking rent, a deposit equal to one month's rent, and the start date. Store `application_id` on the lease. Then
   open the draft, ready for Send for signature. The unit becomes RESERVED automatically (existing unit-status rule).
2. **Lock decisions.** Approve/Reject only from PENDING/UNDER_REVIEW; add an explicit "Reopen".
3. **Leases tab becomes actionable.** The same stage buttons as under the property (send for signature, record move-in
   payment, record notice, end lease), plus **+ New lease** there.
4. **Move-in checklist drafted on signing**, linked to lease, tenant and unit, mirroring the move-out one. The Handover tab
   opens on a **"Coming up"** list (move-ins and move-outs in the next 30 days) instead of an empty property picker.
5. **Renewals start themselves.** The daily lease check creates the renewal notice **90 days** before a fixed-term
   lease ends; the lease requires 2 months' notice of a rent increase. "Offer renewal" opens the DRAFT renewal lease for
   signing, and the screen text is corrected.
6. **Tidy-up rule.** Enquiries with no contact for **30 days** move to WITHDRAWN (reason "no response"). An application
   link unused for 14 days gets **one** reminder, then the enquiry closes at 30 days. Nothing is deleted, and a new message
   from the prospect reopens the enquiry (the WhatsApp merge already does this). Run once now, this clears about 25 dead leads.
7. **Cross-links everywhere.** Viewing → prospect chat; application → viewing and chat; lease → application; checklist →
   lease. Every record shows "came from" and "next step" links.

**Phase 2 — one place to run it**

8. **Leasing board.** One screen replaces the need to visit six tabs: every live prospect as a card in columns
   (New → Screening → Viewing → Applied → Approved → Lease signed → Moving in). Each card shows how long it has waited and
   **one "next step" button** that does the step. The six tabs stay as filtered lists for searching.
9. **Prospect file.** One page per prospect, like Tenant 360: conversation, screening answers, viewings, application and
   documents, deposit, lease and move-in checklist, with a timeline. Every hand-off button lives here.

**Separate, needs your answer first**

10. **The 23 tenants without leases.** If they're current tenants, add each one's current lease in a quick bulk form
    (unit, rent, start and end dates; marked as an existing tenancy, no signing). Then rent, renewals and unit status
    work for everyone. If they're former or prospective tenants, mark them so they drop out of current lists.

## 4a. Phase 1 — BUILT 2026-12-11, DEPLOYED 2026-12-12 ~01:55 UTC (merge `2fb1cca`; Robert: "Merge it into main and deploy")

Robert: "You can proceed with phase one for now." Item 10 is on hold: he is checking himself which of the 23 tenants
are still there. Migration jag_properties **068** was applied before the API deploy (2026-12-12 00:48 UTC).

| Item | What was built | Differs from the plan |
|---|---|---|
| 1 | `POST /applications/:id/set-up-lease` + **Approve & set up lease** / **Set up lease** dialog (name, rent, deposit, start/end, WhatsApp approval, decline the other applicants with or without WhatsApp). Opens the draft on the Leases tab. Repeating it returns the same tenant and draft. | Tenant reuse needs the same phone **and** the same first name or ID number. A 7-digit phone match alone could be someone else. The draft gets the house late fee (5% after 4 days), as Add Lease does. Default term: 1st of next month for 12 months; clear the end date for month to month. |
| 2 | `/decide` only from PENDING/UNDER_REVIEW (409 `ALREADY_DECIDED`); **Reopen for review** (`POST …/reopen`), refused once a lease exists. | — |
| 3 | Leasing → Leases: click a row for the same stage buttons as under the property (one shared component, `LeaseStageActions.tsx`), **+ New lease**, `?focus=` deep links. | Add Lease no longer pre-picks the newest tenant: a wrong-person risk now the applicant path is one step. |
| 4 | Signing drafts the ENTRY checklist, or links one started earlier for the unit. Renewals are skipped. Handover opens on **Coming up** (move-ins and move-outs in 30 days, with checklist state and a lease link). | — |
| 5 | The daily lease check opens a renewal notice 90 days before a fixed-term ACTIVE lease ends. Reminders stop once the tenant answers or a renewal exists; a second **Set up renewal lease** click returns the same draft. Renewals screen shows the tenant, links both leases, and its text now says what really happens. | — |
| 6 | The daily lease check closes enquiries **waiting on the prospect** (NEW_LEAD, VIEWING_SCHEDULED, VIEWED, APPLICATION_SENT, APPROVED) after 30 days with no contact. Skipped: a viewing still to come, a live application. They become WITHDRAWN with `closed_reason NO_RESPONSE_30D`; nothing is deleted. | **No 14-day application-link reminder** (not built: it needs a WhatsApp template; APPLICATION_SENT simply closes at 30 days). A new message from the number opens a **fresh** enquiry rather than reopening the old one (the webhook only reuses open enquiries); setting the stage by hand reopens it. **First run after deploy closes 23** (read-only count 2026-12-11: 14 new leads, 4 application-link-sent, 3 viewing-scheduled, 1 viewed, 1 screening-approved). |
| 7 | Viewing → conversation; application → conversation and lease; enquiry → application and lease; lease → application and move-in/move-out checklist; Coming up → lease. | Not built: application → viewing, and a lease link on each checklist card. |

**Found while building:** production has `prop_property_tenants.last_modified_at` but no migration creates it. A
database built from the migration files therefore could not create a tenant from an application. 068 adds it with
`IF NOT EXISTS` (a no-op on production).

**Tested:** `leasing-handoffs.test.ts` (14 cases) plus the existing lease, unit-status and manual-intake suites: 72/72 as
`jag_app`, on a throwaway `postgres:18` built from all 68 migrations. `enquiry-merge` passes 4/4 as a superuser (its
documented limit). Two `lease-lifecycle` checks were updated for the new ENTRY checklist. API and web type-check; web
build OK; no new lint errors. **Not checked:** a click-through of the new screens in a browser (no signed-in local stack).

## 5. Not in this audit (still open from November)

Rent ledger and late fees (§4.2), the deposit disposition at move-out (§3.12), handover photos (§3.8), proof of service
for notices (§6.5), and the Landlord Business Surcharge figure (§6.1, **Q4 due 31 Dec 2026**).
