# Restructure proposal — making JAG the one place for 2027

> Written 2026-12-04 for Robert to review on **26 Dec 2026**. A proposal, not a decision:
> nothing here is built. It covers four structural changes to the platform, a new way to
> get thousands of physical assets into Inventory, the order to do them in, and the
> decisions Robert needs to make first.
>
> Background: Robert wants JAG Corporate to be the main repository **and** the daily working
> tool for business, personal, health and family in 2027. He has said the current shape of
> JAG is his first attempt at organisation, not a fixed format, and that better structures
> should be proposed wherever they help.

---

## 1. The diagnosis in one paragraph

JAG already has most of the pieces it needs: finance, properties, inventory, vehicles,
documents, medical records, family, a Paper Inbox, a PC intake folder, bank rules and a
morning brief. What makes it feel chaotic is that **the same idea is done several different
ways in different modules.** "Whose is this?" has four answers. "How does paper get in?" has
six. Deadlines live in a dozen tables and only some of them reach the home screen. And there
is nowhere to keep goals or a plan at all. Each change below removes one of those
duplications. None of them throws away existing data.

---

## 2. The four structural changes

### 2.1 One list of "whose is this" (Parties)

**Today** ownership is recorded four different ways:

| Where | How ownership is recorded | Files using it |
|---|---|---|
| Businesses | Their own tenant (`tenant_id`, UUIDs 001–007) | everywhere |
| Finance: accounts, investments, insurance, loans | `owner_entity_id`: UUIDs 001–013, **no table behind it**, no FK | ~20 API files |
| Inventory items and vehicles | `owner_entity`: **free text**, e.g. `'Personal — Robert'` | ~7 API files |
| DocVault, Lifestyle, Medical, Family | `family_member_id` → `fam_family_members` | ~7 API files |

So the same person can be a UUID in Finance, a typed string in Inventory and a family-member
row in Medical Records, and nothing ties the three together. The same goes for a company. It
breaks Golden Rule 2 (Same Language), and it is why a "show me everything about Dad" page
can't be built today.

**Proposal:** one **Parties** register, listing every person and company JAG deals with that
can own things: the seven businesses, Robert, wife, daughter, father, mother and Brian.
Later it can also hold anyone else whose affairs Robert manages.

- Each party's id is **the UUID already in use** (001–013), so `owner_entity_id` stays exactly
  as it is. This respects the locked *Finance Option B* decision: it gives those UUIDs a
  table to point at instead of replacing them.
- A party records its type (person or company), display name, a link to its
  `fam_family_members` row if it is a family member, and its tenant if it is a business.
- Inventory's free-text `owner_entity` moves to an `owner_party_id` using the STD-13
  expand → dual-write → backfill → switch → contract steps. The backfill maps today's
  strings to party ids, and anything that doesn't match goes on a list for Robert.
- Placement: it belongs in `jag_core` (shared master data), read through the API per STD-01.
  **This needs a proper design pass**, because family-member data lives in `jag_family`
  under owner RLS.

**Why it comes first:** the Person pages (2.3), the single intake (2.2) and the
family-mail routing all have to answer "whose is this?". They can't do that reliably until
the answer lives in one place.

### 2.2 One way in (a single Inbox)

**Today** something can arrive through six different routes, and Robert has to know which
one to use:

| Route | What it takes |
|---|---|
| Finance → Paper Inbox (phone/web, Gemini) | receipts and bills |
| `C:\JAG\_INTAKE` (PC, Gemma in Ollama, `send-to-jag.bat`) | statements, loans, investments, insurance |
| Gmail label `JAG-Intake` → `_INTAKE` (`gmail_intake.py`, **one Gmail account only**) | email attachments |
| Properties → WhatsApp Inbox | tenant messages and rent slips |
| Finance → Documents | loan/investment/insurance review queue |
| DocVault upload / medical extraction | identity documents, medical records |

**Proposal:** one **Inbox** that everything lands in first. The system reads each item,
suggests what it is and whose it is (from the Parties list), and Robert confirms with one tap.
It is then filed into the module that already exists for it. The existing review steps
(Finance → Documents approval, medical REVIEW status, rent-slip confirmation) stay. They
simply become the second step after the Inbox and stop being separate front doors.

- The 30 Nov intake consolidation already went most of the way: two routes for paper. This
  goes the rest of the way.
- **Phone first** (Robert's question, 2026-12-04). As of today, statements, loans,
  investments and insurance can only come in through the PC (`_INTAKE` + `send-to-jag.bat`),
  and the Gmail pull (`gmail_intake.py`) is run by hand on the PC. Only receipts and bills
  (Paper Inbox), DocVault files and Inventory photos can be uploaded from the phone. The
  Inbox should accept **every** document type from the phone:
  - **Share to JAG:** add a PWA `share_target` so a file or photo can be shared straight
    from WhatsApp, Gmail, Adobe Scan, Files or Gallery into the Inbox. Nothing like this exists today.
  - **Phone captures, PC reads:** bank statements and personal papers are deliberately read
    by the local model, not Gemini. To keep that, phone uploads of those types wait in the
    Inbox until the PC pulls them, reads them locally and posts the results back. Capture
    happens anywhere; only the reading waits for the PC to be on. Receipts and bills keep
    going to Gemini as now. **Robert decides which types may be read on the server.**
  - **Run the Gmail pull on a schedule**, so labelling an email `JAG-Intake` in the Gmail
    phone app is enough on its own.
- **Family email:** each family mailbox gets a Gmail filter that forwards only bills and
  statements (matched by sender) to Robert's main Gmail, where they pick up the `JAG-Intake`
  label. Personal mail is never forwarded. Robert sets the filters up in each account. JAG
  doesn't need access to those mailboxes. **Superseded 2026-12-10 (§5a):** each mailbox is
  now read and triaged where it lives; this forwarding is kept only as the fallback for
  accounts the triage job can't sign in to.
- **WhatsApp, Facebook and LinkedIn:** for now the rule is to forward or screenshot anything with a
  document or a commitment into the Inbox (phone share-sheet → JAG PWA). A later option
  is forwarding to the JAG WhatsApp number. **Before** that is considered, fix the known
  issue that the WhatsApp webhook processes unsigned requests (open item from 2026-11-26).

### 2.3 Pages for each person and each place

**Today** information is organised by module: Finance, Properties, Medical, Inventory. Robert
thinks in people and places: "Dad's affairs", "45 Eleventh Street". Tenant 360
(Properties → Tenants) already proves the other way works.

**Proposal:** two page types that **show** what other modules hold and store nothing of their
own:

- **Person page** (one per party): accounts and balances, bills and statements received,
  insurance, medical summary, documents, assets owned, upcoming dates. This is what
  makes managing parents' affairs practical.
- **Place page** (one per property or site): units and tenancy, assets at that location
  (from Inventory's location tree), utility accounts, scheduled and reactive maintenance,
  insurance, upcoming dates.

They need no new data, only Parties (2.1) and Inventory's location tree (section 3).

### 2.4 One calendar of obligations, plus a Planner

**Today** deadlines are spread across many tables: expiry dates (~50 columns),
`due_date`, lease `end_date`, `next_due_date`, `next_service_date`, `warranty_expiry`,
`registration_expiry` and others. Home → **Needs you** pulls in only some of them (lease
expiry, expiring insurance, open tickets, rent, expenses, Paper Inbox). Vehicle
registration, warranties, scheduled maintenance, tax filings and statement days aren't
there. **There is no goals or planning module at all** (checked 2026-12-04; the only
"goals" in code are HR performance reviews and the fitness coach).

**Proposal**, built as one new module, **Planner**:

1. **Obligations calendar:** one read-only view of every dated obligation across modules,
   plus recurring ones that no module holds today:
   - a monthly statement checklist, one line per bank, portfolio and card, per person;
   - tax and filing dates (e.g. Landlord Business Surcharge each quarter);
   - utility bills and licence renewals.
2. **Goals:** 2027 goals grouped by life area (Business, Finance, Health, Family, Personal
   development, Hobbies, Home and admin) and by party, each broken into quarterly targets.
   Progress is ticked by hand at first. Later it can read numbers JAG already has, such as
   net worth, rent collected, biometrics or units let.
3. **Weekly review:** a single screen to work through each week: empty the Inbox, check the
   obligations due in the next 14 days, check goal progress, set the top three for the week.
   The morning brief gains "top three today".

This is the piece that turns JAG from a filing cabinet into the working tool.

---

## 3. Inventory: a way to record thousands of assets

### What exists

- **Schema (jag_commercial 038–041):** nested locations (`parent_location_id`,
  `location_type` BUILDING / AREA / CONTAINER), item ownership, purchase, warranty, expiry,
  maintenance and loan dates, plus `capture_fingerprint` for re-import safety. Barcodes and
  photos per item also exist.
- **Capture method** (`digital-os/CAPTURE_PROTOCOL.md`): walk a site recording audio and
  taking photos. Vision reads brand, model and serial from the photos, and narration only
  supplies the room, a marker word, the quantity and the owner.

### The gaps

- **Only 13 items have been captured**: one test run, JABCO back office, 2026-07-19.
- The capture process needs the PC at every step: transfer the recording and photos, run
  `inventory_capture.py`, correct a CSV, run `inventory_import.py`. That's fine for 13 items
  and unworkable for thousands. Robert's own note is that he stopped using JAG when entry
  took too many steps.
- **The nested-location columns aren't used by any screen or API yet:** `items.ts` and
  `Inventory.tsx` never read `parent_location_id` or `location_type`. Locations are
  effectively still a flat list.
- There's no way to print a QR label for a location or container.
- 038–041 aren't yet registered in `docs/migrations.md`. It's a known gap, and it should be
  fixed when this work starts.

### The approach

**1. Don't record every item individually. Use three tiers.**

| Tier | What qualifies | How it is recorded |
|---|---|---|
| **A: individual** | Worth more than a threshold (Robert to set, e.g. TT$1,500), **or** has a serial number, is insured, is depreciated by a business, gets lent out, is under warranty, or needs servicing | One item: photos, serial, owner, dates |
| **B: lot** | Everything else worth keeping | One item per container or pile, e.g. "Tool cabinet 2: hand tools, ~60", with a photo of the contents and a rough count. This uses the existing `quantity_on_hand` and `unit_of_measure`, so no schema change is needed. |
| **C: not recorded** | Consumables, low-value items, junk | Goes on a **sell / donate / dump** list instead |

**2. Sort before you record.** Before capturing a site, do a keep / sell / donate / dump pass.
Cataloguing junk wastes the capture time, and the sell pile is 2027 income. A simple
"For sale" status on items (later) would let the sell list feed listings the same way unit
listings do today.

**3. Locations first, then items.** For each site, build the location tree first
(site → area → container) and stick a QR label on every container and storeroom. After that,
"Where is the tile cutter?" is answered by "Container 17", and scanning the label shows what
is in it.

**4. Capture on the phone, not the PC: a Quick Capture screen.** This uses the same
"scan now, file later" pattern as the Paper Inbox:
1. Scan the container's QR label, or pick the location.
2. Take photos.
3. Hold to speak a few words: "forty of these", "mine, not JABCO's".
4. The item drops into a review list. Vision fills in brand, model and serial, and Robert
   confirms in batches later.

The existing PC capture pipeline stays for big walk-throughs. Quick Capture is for
everything else.

**5. One site per session, starting where the most value is.** The target is all Tier A
assets recorded by the end of Q1 and Tier B by the end of Q2. Progress is measured by
**locations completed**, not by item count.

### Build pieces

- Location tree in the API and Inventory UI (uses the columns already in 038).
- QR label sheet for locations (print from the location tree).
- Quick Capture (phone PWA) with a review list.
- Sell / donate / dump status on items.

---

## 4. Order of work

Effort is in **working sessions** (one focused Claude session, roughly half a day) and is a
rough guide, not a quote.

| When | What | Effort | Depends on |
|---|---|---|---|
| **Dec 4–12** | Deploy what is already built: Paper Inbox and intake consolidation (jag_family 041), lease lifecycle (jag_properties 067) and one unit status. Robert lists every account (bank, portfolio, card, property, utility, insurer, with whose it is) and switches each one to e-statements. Family mailbox forwarding filters. | 1–2 + Robert's time | — |
| **Dec 13–25** | **Holiday — no build work.** | — | — |
| **Dec 26–31** | Robert reviews this proposal and makes the decisions in §5. File the Landlord Business Surcharge Q4 (due 31 Dec). Write 2027 goals (on paper is fine). | Robert's time | — |
| **Jan, weeks 1–2** | **Planner v1:** goals, recurring obligations (statement checklist first), weekly review screen. Load the 2027 goals and the account list into it. | 3–4 | — |
| **Jan, weeks 3–4** | **Parties register:** design pass, table, map UUIDs 001–013, link family members. Inventory `owner_entity` → `owner_party_id` (STD-13 steps 1–3). | 3–4 | — |
| **Feb** | **Inventory:** location tree UI, QR labels, Quick Capture, sell/dump status. Site walks begin (one site per session). | 4–5 | Parties |
| **Mar** | **Obligations calendar** reads every dated table across modules and joins Needs you and the morning brief. | 2–3 | Planner, Parties |
| **Mar–Apr** | **Single Inbox:** one front door with suggestions and routing into existing modules. Fix the WhatsApp webhook signature check first. | 4–6 | Parties |
| **Q2** | **Person and Place pages.** | 3–4 | Parties, location tree |

Monthly from January: **statement day** (e.g. the 5th), worked from the Planner checklist.
The aim is one hour a month or less.

Backlog work carried into Q1 alongside the above: the Money Manager reconciliation import
(waiting on bank statements in `Desktop\Bills`), lease amounts for the 25 vacant units, and
listing content for the other 24 units.

---

## 5. Decisions Robert needs to make (by 26–31 Dec)

1. **Approve, change or drop each of the four structural changes.** They can be taken
   separately, but Parties is a prerequisite for most of the rest.
2. **Tier A threshold** for inventory, e.g. TT$1,500, or a different rule.
3. **The list of sites** for inventory, in the order to walk them.
4. **Which family mailboxes** get the bills-and-statements forwarding filter: father,
   mother, wife, daughter, Robert's other accounts.
5. **Which people go in Parties beyond the current 13 UUIDs**, if anyone.
6. **Life areas for goals:** keep the seven in §2.4 or change them.
7. **Statement day:** which day of the month.
8. **Server or local reading:** which document types uploaded from the phone may be read on
   the server by Gemini, and which must wait to be read locally on the PC. Today bank
   statements and personal papers are local-only (§2.2).

---

## 5a. Robert's answers so far (2026-12-10) and the resulting plan

**Decided:**
- **Planner goes first**, and it is **tied to Google Calendar**, not standalone. Plan: Google
  Calendar stays the place for time (appointments, reminders on the phone). The Planner holds
  goals, recurring obligations and the weekly review. JAG **writes** every dated obligation
  into one dedicated "JAG" Google calendar (one-way, as viewings, CRM follow-ups, insurance,
  vehicle, maintenance, inspection and clinic events already are via `lib/google-calendar.ts`)
  and **reads** Robert's main calendar read-only, so the weekly review and morning brief show
  appointments next to deadlines. No two-way editing sync (conflicts, duplicates).
- **Inventory: go with the proposal as written** (tiers A/B/C, TT$1,500 Tier A threshold,
  locations first, QR labels, phone Quick Capture). Robert: "any suggestion you make, I'll go
  with and we'll see if it works."
- **Sell list** (new): items get a status Keep → For sale → Listed → Sold / Donated / Dumped,
  with asking price, condition and photos. A "For sale" screen pulls them out separately and
  produces a ready-to-paste Facebook Marketplace post (text + photos to download; Marketplace
  has no posting API for individuals, so posting stays manual) or an auction lot sheet (PDF).
  Sold price is recorded as income. Tier C things can go straight onto the sell list with one
  photo and a price, without full capture.
- **Kitchen / household supplies** (new): a quick "Supplies" list for staples, one tap to mark
  each Full / Low / Out (counts optional). Low and Out items build a shopping list that can be
  shared to WhatsApp and appears in the morning brief. Built on IMS items (`reorder_point` and
  `GET /items/low-stock` already exist, and the Inventory screen already flags low stock in red),
  located under Home → Kitchen.
- **JAG Entertainment bar stock** (new): `ent_products.stock_qty` already goes down with every
  sale on a tab, but there is no reorder level or alert. Add a reorder level per product, a
  low-stock list and an order list per supplier, using the same "low → list" logic as Supplies.

**Email (new requirement):** Robert manages several addresses of his own plus his parents'
and sometimes his daughter's, and wants one inbox that can be filtered and triaged.

**Decided 2026-12-10: read each mailbox where it lives — no forwarding of all mail.**
Forwarding everything into one hub was considered and dropped: it copies every message into
Robert's account, and free Google storage (15 GB, shared by Gmail, Drive and Photos) would
fill with other people's promotions and attachments. Instead:
1. **Reading:** every account is added to the Gmail app on Robert's phone, whose **"All
   inboxes"** view shows them in one list. Nothing is copied; each account keeps using its own
   storage. Robert can start this now.
2. **Triage:** a scheduled job signs in to **each account directly** (one-time OAuth sign-in per
   account, read and label only) and sorts every new message into Action needed /
   Bill-statement / Appointment / FYI / Promo, applying the label in that account. Bills and
   statements go to the JAG Inbox (§2.2), dates go to the Planner and the JAG calendar, and
   the morning brief gives one combined list of "emails that need you", tagged with whose mail
   it is (from Parties, §2.1). It never sends, deletes or unsubscribes without Robert's OK.
3. **Fallback — forward only what matters:** for any account Robert can't or shouldn't sign
   in to, that account forwards only bills, statements, banks, government and mail from real
   people to Robert's main Gmail (the original §2.2 idea). Promotions and newsletters stay
   behind, so storage barely moves.
4. **Consent:** parents and daughter agree before their account is signed in to the triage
   job. Their mail stays in their own accounts; JAG stores only the labels and the items
   that need action (bills, dates), not the mailboxes.

Still needed from Robert: the list of addresses, which provider each is on (Gmail, Outlook,
other — non-Gmail accounts need a different sign-in), and which accounts use the fallback.

**Order now:** Planner + Google Calendar link (Jan wks 1–2) → Parties (Jan wks 3–4) →
Inventory with Sell list, Supplies and bar reorder levels (Feb) → Obligations calendar (Mar) →
single Inbox including email triage (Mar–Apr) → Person/Place pages (Q2). Adding the accounts
to the Gmail app (step 1) is setup Robert can do any time; it doesn't wait for the build.

---

## 6. What this proposal deliberately does not change

- Any locked architecture decision in `CLAUDE.md`. Parties sits **on top of** Finance Option
  B's `owner_entity_id`, it doesn't replace it.
- The local-first rule for medical source documents (they stay on disk) and the no-auto-post
  rules (rent-slip OCR, Paper Inbox → expense, Finance → Documents approval).
- Existing data: every schema change follows STD-13, and nothing is dropped in the same
  cycle it is replaced.
