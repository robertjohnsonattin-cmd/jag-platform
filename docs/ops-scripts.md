# VM cron jobs & local scripts

> Split out of CLAUDE.md.

### VM Cron Scripts (`jag-infra/scripts/`)

**Auth pattern (fixed session 2026-07-22):** all VM-scheduled scripts that call the JAG API now authenticate via the dedicated Keycloak client `jag-cron-service` (`client_credentials` grant, realm role `jag_cron_service`) — **never** ROPC (`grant_type=password`) against Robert's real account. The old ROPC pattern intermittently tripped Keycloak's per-user brute-force lockout across every script sharing that account. `auth.ts` maps the `jag_cron_service` realm role to Robert's real owner context (same pattern as the auditor-portal branch), so owner-scoped RLS behaves identically to Robert's own calls. **New scheduled scripts should follow this pattern from the start** — `KC_CLIENT_ID="jag-cron-service"`, `KC_CLIENT_SECRET="${KC_CRON_CLIENT_SECRET:?...}"`, body `grant_type=client_credentials` (no `username`/`password`). See [[project-cron-ropc-auth-failures]] in Claude's memory for full detail.

| Script | Schedule (UTC) | Schedule (TT) | Purpose |
|---|---|---|---|
| `backup-databases.sh` | 02:00 | 22:00 prev. day | pg_dump all 5 DBs |
| `fx-rates-sync.sh` | 10:00 | 06:00 | Seed USD + CNY → TTD rates from open.er-api.com |
| `cleanup-stale-statements.sh` | 07:00 | 03:00 | Delete PENDING bank statement jobs + MinIO objects older than 7 days |
| `rent-reminders.sh` | 12:00 (was 07:00 until 2026-11-25) | 08:00 | Two WhatsApp sends in one run: `jag_rent_reminder_d5` **once, exactly 5 days before due**, and `jag_rent_reminder_d1` once, the day before due. Until 2026-11-25 the D-5 message was re-sent daily until paid, late periods included; see below |
| `rent-missed-d1.sh` | 13:00 (was 09:00 until 2026-11-25) | 09:00 | `jag_rent_missed_d1` — periods whose due date was yesterday and still show no payment recorded; dedup via `missed_d1_sent_at`. **From 2026-11-25 (deployed):** first marks every unpaid month past due LATE (`markLatePeriods`), whether or not a message went out. Skips months whose payment slip is waiting for review |
| `rent-arrears-escalation.sh` | 09:30 (per its header) | 05:30 | **Installed** (checked 2026-11-25: `30 9 * * *`). It only queues approvals, so its hour doesn't matter to tenants, and its order relative to `rent-missed-d1` no longer matters because both mark LATE first. `POST /rent-schedule/queue-arrears-escalation` queues the D+7 formal demand and D+14 legal notice into WA Approvals and never sends directly. It used to match the exact day only, so a missed run skipped that escalation. **From 2026-11-25 (deployed):** it marks LATE first, catches up within 7 days, raises each escalation once per month (a dismissed one counts), and skips months whose payment slip is waiting for review. **The first run after deploy may queue demands for months 7–20 days overdue that the old code skipped. Check them in WA Approvals before approving** |
| `viewing-reminders.sh` | 00:00 * | 20:00 * | Hourly — send WhatsApp viewing reminders for viewings in next 2h |
| `post-viewing-app-link.sh` | 00:30 * | 20:30 * | Hourly (at :30) — send application link to COMPLETED viewings in last 24h |
| `renewal-notices.sh` | 13:00 (was 08:00 until 2026-11-25) | 09:00 | Send D-60/D-30/D-14 WhatsApp renewal notices for expiring leases. **Note:** this only processes existing `prop_renewal_notices` rows, and nothing creates them, so it currently sends nothing (`docs/leasing-audit-2026-11.md` §3.11) |
| `sla-monitor.sh` | */30 * | every 30 min | Mark open maintenance tickets where SLA hours exceeded; creates BREACH update log |
| `stale-listing-alert.sh` | 09:00 | 05:00 | WhatsApp alert to Robert for units LISTED >14 days without a booked viewing; deduped via `stale_alert_sent_at` on prop_units |
| `gps-battery-monitor.sh` | 0 * * * * | every hour | Poll Traccar positions API for batteryLevel on all non-RETIRED trackers; insert into `gps_battery_log`; fire low-battery JAG notification (≤20%, deduped 8h) |
| `daily-brief.sh` | 11:00 | 07:00 | **Added 2026-10-21.** `POST /daily-brief/send` → WhatsApp template `jag_owner_daily_brief` to `JAG_OWNER_PHONE` with today's "Needs you" counts; skips quiet days. Pre-create + chown `/var/log/jag-daily-brief.log`. `FORCE=true` for a test send |
| `create-daily-brief-template.sh` | one-time | — | Submits `jag_owner_daily_brief` (UTILITY, 8 vars) to Meta. Never delete it while PENDING — edit after approval instead |
| `setup-minio-policy.sh` | one-time | — | Create `jag-app-buckets` IAM policy + attach to jag_app user; re-run after MinIO data wipe |
| `fdw-rotate-password.sh` | manual | — | Resync FDW USER MAPPING passwords after jag_app PG credential rotation |

**Daily lease check (2026-11-25, NOT deployed yet).** Once the lease-lifecycle code is deployed, `rent-reminders.sh`
(`/send-reminders`, 08:00 TT) and `rent-arrears-escalation.sh` (`/queue-arrears-escalation`, 05:30 TT) both start with
`advanceLeaseStages`. It moves SIGNED leases to ACTIVE on their start date, puts a lease past its end date on
HOLDING_OVER (or EXPIRES it once a renewal starts), tops up rolling rent months, and switches off the listing of any
unit that has been let (`lease_stages.unlisted`, leasing audit §4.3, 2026-11-26). A failure there is logged
(`DAILY_STAGE_CHECK_FAILED`) and never stops the rent run. Both responses include `lease_stages`. No crontab change is needed.

**Tenant-facing messages at 03:00–05:00 TT, and a daily "due in 5 days" (both fixed 2026-11-25).**
Two problems were found by the 2026-11-24 leasing audit.

1. The D-5 query had no lower bound, included LATE periods and re-sent every 23 h. A tenant got "your rent is due in 5 days"
   every morning from D-5 until paid, including tenants already weeks late. The approved copy is fixed text. **Fixed in code**
   (`d5ReminderCandidates()`: exactly `CURRENT_DATE + 5`, `reminder_d5_sent_at IS NULL`, UPCOMING/REMINDER_SENT).
2. The tenant crons ran at 03:00, 04:00 and 05:00 TT. **Moved to 08:00–09:00 TT on 2026-11-25** (Robert approved), by
   changing only the hour field on three lines of the VM crontab. The previous crontab is saved on the VM as
   `~/crontab.backup.20261125-150558`.
   - `rent-reminders.sh`: `0 7` → `0 12`
   - `rent-missed-d1.sh`: `0 9` → `0 13`
   - `renewal-notices.sh`: `0 8` → `0 13`

   The other scripts are unaffected. `rent-missed-d1` (D+1) still runs after `rent-reminders`. `rent-arrears-escalation`
   (05:30 TT) now runs before both, which is fine: every one of them marks months LATE first. It still runs before
   the 07:00 TT morning brief, so the brief's late count and approvals are up to date.

**"D-5" rent reminder was actually D-3 — fixed (found + fixed session 52, 2026-07-28).**
`rent-reminders.sh`'s own header comment said `jag_rent_reminder_d5 — 5 days before due date`, the
WhatsApp template is named `jag_rent_reminder_d5`, and the DB column is `reminder_d5_sent_at` —
three independent places all said 5, but the endpoint's actual `WHERE` clause
(`routes/properties/rent-schedule.ts` → `POST /send-reminders`) checked
`rs.due_date <= CURRENT_DATE + INTERVAL '3 days'`. Found while checking whether Ashante Charles
(first payment due 2026-08-01) would get a reminder in time, and whether the WhatsApp message text
itself says "5 days" as static approved copy — it does not carry a dynamic day-count variable, so
any day-count language in the approved template is fixed text that cannot track the real trigger
window. Robert chose to standardize on 5 (matching the name/template/column) rather than rename
everything to 3. **Fixed to `INTERVAL '5 days'`, deployed same day.** No backfill/manual catch-up
needed — the daily cron hadn't yet run against the old code for the newly-relevant window, so the
very next scheduled run already used the corrected 5-day rule for every tenant, not just Ashante.

### Paper Inbox watcher (`scripts/paper-inbox/`) — added 2026-11-30, run by hand
Turns the paper pile into filed scans. **Not** the statement watcher (`scripts/stmt-watcher/`, bank statements only) and **not** `doc-import` below (loan/investment/insurance).
- Build once: `npm install && npm run build` in `scripts/paper-inbox/`. Run: double-click `run-now.bat` (or `node dist/index.js`, `--dry-run` to see what would happen).
- Config: `inbox-config.json` (copy of `inbox-config.example.json`): `filing_root` (default `C:\JAG Filing`) and `folders[]` — each `{ name, mode: "jag"|"local", path, entity_id? }`. Inbox folders are created on first run.
  - `"jag"` → each scan is POSTed to `/api/v1/finance/paper-inbox` (one per request), lands in **Finance → Paper Inbox** already read (Gemini), then the local file moves to `Filed\<name>\YYYY\MM\2026-11-14_Massy-Stores_1250.00.jpg`. `entity_id` pre-selects "whose expense". A scan JAG already has → `Filed\<name>\_duplicates\`.
  - `"local"` → **personal papers; never leave the PC.** Photos: Windows' built-in OCR (`win-ocr.ps1`, rebuilds printed rows from word positions) → Ollama text model picks vendor/total/date → filed the same way + one row in `Filed\<name>\register.csv` (opens in Excel; formula-injection-safe). A total/date the model gives that is not in the OCR text is dropped from the file name and marked LOW. PDFs with a text layer → text model; scanned PDFs and HEIC → filed as `undated_unknown_…` for a manual look. No OCR → `llava` fallback, total never trusted.
- Credentials: `.env.paper-inbox` (`KC_USERNAME`, `KC_PASSWORD`, `KC_SECRET`, `JAG_API_URL`, `OLLAMA_URL`, `OLLAMA_MODEL_TEXT` default `llama3.2`, `OLLAMA_MODEL_VISION` default `llava`). If absent, falls back to `../stmt-watcher/.env.stmt-watcher` — **but deliberately ignores its `LLM_URL`/`LLM_MODEL`, which point at LM Studio** (found 2026-11-30: LM Studio answers Ollama's `/api/chat` with an error that was being filed as "unread").
- Failure handling: JAG/Ollama/sign-in unreachable or misconfigured → file **stays in the inbox** (rest of that folder skipped this run). JAG refusing a file (4xx) → `<inbox>\_failed\` + `.error`.
- Not a scheduled task (unlike stmt-watcher, whose `register-task.ps1` writes `KC_PASSWORD` in plain text into `run-watcher.ps1` — not copied here).
- Tested 2026-11-30 against a scratch folder with synthetic receipts (production API never contacted): local OCR path read Superpharm / 177.18 / 2026-11-14 correctly, ~13 s per receipt; llava alone had read 17.80 / USD / 2022.

### Local Extraction Script (`scripts/doc-import/`)
Path 2 local extraction — reads PDFs from local hard drive, Ollama extracts, posts to API. **File never uploaded to cloud.**
- Build: `npm install && npm run build` in `scripts/doc-import/` (uses local `npx tsc` — global tsc not required)
- Usage: `node dist/extract.js --type <bank-statement|loan|investment|insurance> --file "C:/JAG Filing/..." [--entity <uuid>] [--account <uuid>] [--dry-run]`
- Config: `scripts/doc-import/.env.doc-import` — `KC_USERNAME`, `KC_PASSWORD` (never commit), `JAG_API_URL`, `OLLAMA_URL`, `OLLAMA_MODEL`
- Auth: Keycloak ROPC (password grant) — token cached per run with 30s early-expiry buffer
- **PDF extraction:** uses `pdf-parse` v1.1.1 — handles FlateDecode-compressed PDFs (e.g. Microsoft Reporting Services output). The old latin1 byte-scan is replaced; raw binary PDFs now decode correctly.
- **TTCD pre-parser (investment type only):** if the PDF matches the Trinidad & Tobago Central Depository (TTCD/TTSE) statement layout (`Closing Balance:` + `Net Movement:` markers), the script bypasses Ollama entirely and parses all holdings programmatically — 100% accuracy, ~2 seconds. Known TTSE tickers hardcoded in `TTSE_TICKERS` array for clean name splitting (add new tickers there when encountered).
- **IBKR pre-parser (investment type only, added 2026-06-16, session 14):** if the input file is a CSV export of an Interactive Brokers **Activity Flex Query → Open Positions (Summary)**, the script bypasses Ollama entirely via `parseIbkrPositions()`. Header matching is normalized (case/space/punctuation-insensitive) to tolerate IBKR's varying column-name conventions.
  - **Required Flex Query field selection** (Performance & Reports → Flex Queries → Create Activity Flex Query → Open Positions, Summary level, output format CSV): Account ID, Symbol, Description, Asset Class, Currency, Quantity, Mark Price, Position Value, Cost Basis Price, Cost Basis Money, Unrealized P/L, Report Date.
  - **Asset class mapping** (`IBKR_ASSET_CLASS_MAP`): `STK→EQUITY`, `ETF→ETF`, `FUND→MUTUAL_FUND`, `BOND→BOND`, `CASH→CASH_EQUIVALENT`. Any other class (`OPT`, `FUT`, `FOP`, `WAR`, `CFD`, etc.) is skipped with a console warning — derivatives aren't tracked in `fin_investments`.
  - **Short/closed positions** (`quantity <= 0`) are skipped with a warning.
  - **FX conversion:** IBKR's `FXRateToBase` converts to the account's own base currency, not TTD, so it's ignored. The script instead calls `GET /finance/fx-rates/:currency/latest` per holding currency and converts `PositionValue`/`FifoPnlUnrealized` into `current_value_ttd`/`unrealised_gain_ttd`. If no TTD rate is on file for that currency, those two fields are left blank — sync first via `POST /finance/fx-rates/sync` or add a manual rate, then backfill via the Investments Update modal.
  - **Not idempotent across reruns:** like the TTCD path this is a plain `INSERT` via `/finance/investments/import` (`idempotency_key` is accepted by the Zod schema but not enforced against the table) — rerunning the same export creates duplicate rows. Use for point-in-time backfill, not a recurring sync. For ongoing valuation updates on holdings already imported, use the Investments panel Update modal (auto-logs to `fin_investment_valuations`).
  - Usage: `node dist/extract.js --type investment --file "C:/path/IBKR_OpenPositions.csv" --entity <uuid> [--dry-run]`
- **Ollama settings:** `num_ctx: 16384` (prevents truncation on longer prompts), timeout 600 s, 2-attempt retry, robust JSON extractor (brace-depth scanner handles prose before/after JSON).
- **Running KC_PASSWORD at runtime (don't store in file):** `$env:KC_PASSWORD = "xxx"; node dist/extract.js ...`
