# Finance module rules

> Split out of CLAUDE.md. Read this before touching investments, insurance, net worth, or document extraction.

### Insurance consolidation — single source of truth (session 28)
`fin_insurance_policies` (jag_family) is the **only** insurance table. There is no `prop_insurance` table and no insurance columns on `ims_vehicles`.

- **Linking policies to assets:** `insured_asset_ref UUID` is a soft cross-DB reference (no FK per STD-01). Set to `property.id` for property insurance, `vehicle.id` for vehicle insurance.
- **`insured_asset_type`:** ENUM (`PROPERTY`, `VEHICLE`, `OTHER`) — always set when `insured_asset_ref` is provided.
- **Per-section UI:** Properties Insurance tab and Vehicles 🛡 Insurance tab both query `GET /finance/insurance/policies?insured_asset_ref=<id>`. Finance Insurance shows all policies (no filter).
- **Policy types available:** PROPERTY, VEHICLE, LIABILITY, LIFE, HEALTH, BUSINESS_INTERRUPTION, MARINE, PROFESSIONAL_INDEMNITY, SURETY_BOND, PERFORMANCE_BOND, BUILDING, CONTENTS, FLOOD, FIRE, COMPREHENSIVE, OTHER.
- **`sub_type`:** optional free-text refinement (e.g. "All-risks", "Third-party only", "TWOC").
- **`coverage_amount` and `premium_amount` must be positive** (Zod `.positive()`) — never pass 0; frontend defaults to 1 when blank.
- **Frontend `AddPropertyInsuranceModal`** and **`VehicleInsuranceTab`** both use plain `async/await` (not `useMutation`) to ensure errors surface — `useMutation` with `onError` was silently swallowing errors in this codebase.

### Investment FX conversion rule — CRITICAL
`fin_investments.current_value_ttd` is **always stored in TTD** — never in native currency.

- **DB → display (native):** `nativeValue = ttdValue / rateMap[currency]` (divide)
- **Form entry → DB (save):** `ttd = enteredNativeValue * rateMap[currency]` (multiply)
- **Aggregating totals:** sum `parseFloat(current_value_ttd)` directly — **never** multiply by rateMap again
- `rateMap['TTD'] = 1` so TTD-denominated holdings always pass through unchanged

Violations cause silent inflation: a $5M TTD investment stored correctly in the DB would display/total as ~$33.8M when mistakenly multiplied by the USD rate (6.77).

### Net Worth Snapshot — stale data behaviour
`POST /finance/net-worth/snapshot` upserts on `(owner_id, owner_entity_id, snapshot_date)` — one row per entity per day. If property valuations are edited **after** a snapshot is taken on the same day, the snapshot will be stale. Fix: `DELETE FROM fin_net_worth_snapshots WHERE snapshot_date = 'YYYY-MM-DD'` then retrigger from Finance → Net Worth → Take Snapshot. This happened 2026-06-11: `JAG Properties Management` and `62 Ariapita Avenue` valuations were cleared at 17:19 but snapshot was already taken at 06:36.

### Beneficial-ownership cap table (session 26)
`fam_ownership_stakes` (jag_family, migration 017, owner RLS) records **who beneficially owns what**, with % shares — covers business entities (e.g. BAR+Club registered solely under Zhanghua) AND personally-held assets. One row = a family member owns N% of a `subject_kind` ∈ `ENTITY|PROPERTY|ITEM`:
- `ENTITY` → `subject_id` is an `owner_entity_id` UUID (tenant 001-007 or personal finance entity 008-013).
- `PROPERTY` → `prop_properties.id` (jag_properties, soft ref). `ITEM` → `ims_items.id` (jag_commercial; vehicles are items with `is_asset=true`).
- `subject_label` is denormalized (cross-DB, no FK per STD-01).

Routes: `routes/family/ownership.ts` (mounted **2nd** at `/api/v1/family`, after familyRouter — order is fine, no path overlap). `/ownership` CRUD, `/ownership/subjects` (picker: entities constant + properties + is_asset items, cross-DB like net-worth), `/ownership/allocation` (Σ% per subject → flag ≠100%), `/members/:id/holdings` (rollup).

**Rollup math:** ENTITY stake value = `ownership_percent × latest fin_net_worth_snapshots.net_worth_ttd` for that `owner_entity_id`. PROPERTY/ITEM stake value = `% × current_valuation`/`unit_value`. **So entity values require a fresh net-worth snapshot** — entities with no snapshot attribute 0 until Finance → Net Worth → Take Snapshot is run.

**CRITICAL — net-worth double-count guard:** `routes/finance/net-worth.ts` reads `fam_ownership_stakes` up front and **excludes** any `prop_properties`/`ims_items` row that has a direct PROPERTY/ITEM stake from its entity's physical/property sum (`AND NOT (id = ANY($1::uuid[]))`). A directly-owned asset is attributed to the person, not the entity. **Do not remove this exclusion** or directly-owned assets get counted twice (once under their entity, once under the person). Consolidated total stays correct.

Frontend: `pages/Ownership.tsx` (nav `/ownership`) — By Entity (cap-table editor) + By Person (estate rollup); `api/ownership.ts`. Family member modal has an Estate section (lazy `/holdings`).

### IMS valuation — stock vs fixed assets
`GET /ims/valuation` returns two separate sums. The correct SQL (in `routes/ims/items.ts`):
- `total_stock_value` = `SUM(qty * unit_value) WHERE is_asset IS NOT TRUE` — consumable inventory only
- `total_asset_value` = `SUM(qty * unit_value) WHERE is_asset = true` — fixed assets only

Never let items appear in both sums. The previous bug counted `is_asset = true` items in both totals (fixed 2026-06-17).

### How financial paper gets into JAG — two channels (since 2026-11-30)
1. **On the PC: `C:\JAG\_INTAKE`** (the digital-os pipeline in the *Laptop Cleaning Up and Reconciliation* project, not this repo). Anything dropped there is read locally by Gemma 4 E4B in Ollama, classified, renamed and filed to its cloud folder (personal papers stay local). Bank statements, loans, investments and insurance are then sent to JAG by `digital-os/tools/jag_post.py` (double-click `send-to-jag.bat`; dry-run first, asks for the JAG password):
   - statements → `POST /finance/bank-statements/import` → `fin_transactions` (pending review) + `fin_pending_review_queue`; the account is matched on `account_number_last4` in the statement text, else asked.
   - loan / investment / insurance → `POST /finance/document-jobs/import` → `fin_document_jobs` row in **REVIEW** (`storage_path = 'local:<file name>'`: the file stays in Robert's folders and JAG never deletes it). Robert picks the entity and approves in Finance → Documents.
   - TTCD depository PDFs and IBKR Open Positions / Forex Balances Flex CSVs are parsed exactly (no model) in `jag_post.py` (ported from the old doc-import).
2. **On the phone / web: Finance → Paper Inbox** (receipts and bills only, read by Gemini on the server). Quick Expense's "Scan receipt" uploads into the same inbox, so a scan is never lost if the form is abandoned.

**Retired 2026-11-30** (copies in `C:\JAG\_ARCHIVE\retired-code-2026-11-30\`): the Bank Statements and Documents web uploads, `POST /document-jobs/trigger|listen` ("Process now"), the nightly `scripts/ollama-batch` + its scheduled tasks, `scripts/stmt-watcher`, `scripts/doc-import`, `scripts/paper-inbox`, `jag-api/src/batch/` + `lib/extractor/`, `POST /expenses/scan-receipt`, and the unreviewed `POST /loans/import`, `/investments/import`, `/insurance/policies/import`. `fin_bank_statement_jobs` and older `fin_document_jobs` rows are kept as history.

**fin_document_jobs** (`jag_family`): `doc_type` LOAN | INVESTMENT | INSURANCE; `status` REVIEW → APPROVED (PENDING/PROCESSING/FAILED only on rows from the retired upload); `extracted_data JSONB` until approved; `target_record_ids UUID[]` on approval. Approve writes to `fin_mortgages_loans` / `fin_investments` / `fin_insurance_policies`. RLS: `owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid`.

**Extraction prompts** live in `digital-os/tools/jag_ingest.py` (`STMT_PROMPT`, `DOC_PROMPTS`) — the schemas the approve step expects.

**ANNUITY** added as valid `investment_type` to `fin_investments` CHECK constraint (migration 008).


### Bank rules & receipt scan (2026-10-21)
- `applyBankRules()` (`jag-api/src/lib/bank-rules.ts`) must run on a client already inside owner RLS (`withOwnerRLS`, or `BEGIN` + `set_config(..., true)`) — on a bare connection it silently matches nothing.
- Rules only ever write to `category IS NULL OR 'UNCLASSIFIED'` rows. Keep it that way: a hand-set category must never be overwritten by automation.
- Rule categories must stay in sync in three places: jag_family 040 CHECK, `TXN_RULE_CATEGORIES` (API), `RULE_CATEGORIES` (`jag-web/src/lib/bankRules.ts`). If `fin_transactions.category` gains a value, add it to all three.
- Receipt photos are shrunk client-side before upload (`jag-web/src/lib/imageCompress.ts`) and go into the Paper Inbox (`POST /finance/paper-inbox`); on Save the paper is linked to the expense as its receipt. Never make a receipt scan auto-save an expense.
