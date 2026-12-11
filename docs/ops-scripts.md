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
| `daily-brief.sh` | 11:00 | 07:00 | **Added 2026-10-21; by email since 2026-12-10.** `POST /daily-brief/send` → **emails** today's "Needs you" counts to Robert (API env `SMTP_USER` + `SMTP_PASS` Gmail app password, optional `OWNER_BRIEF_EMAIL`); skips quiet days. Log `complete … "via":"email"`. Pre-create + chown `/var/log/jag-daily-brief.log`. `FORCE=true` sends even on a quiet day (use it once after setup to test). |
| `create-daily-brief-template.sh` | — (retired 2026-12-10) | — | Submitted WhatsApp template `jag_owner_daily_brief` (UTILITY) to Meta. **No longer used:** the brief goes by email (free). The template can stay on Meta unused (never sent = never billed) or be deleted in WhatsApp Manager. Do not re-run. |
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

### PC intake — lives in digital-os, not in this repo (since 2026-11-30)
The PC side of getting paper into JAG is the `C:\JAG\_INTAKE` pipeline in the *Laptop Cleaning Up and Reconciliation*
project (`Claude/digital-os/`). Its scheduled tasks are `JAG-Intake-Watcher` (logon) and `JAG-Intake-Autofile` (every
15 min); it reads with Gemma 4 E4B in Ollama. Financial data goes to JAG only when Robert runs
`digital-os/tools/send-to-jag.bat` (`jag_post.py`: dry-run, then asks; JAG sign-in in `config/jag-api.local.env`,
password asked at run time).

**Retired 2026-11-30** — `scripts/ollama-batch/` (nightly 02:00 batch + "Process now" listener, tasks
`JAG-Ollama-Batch` and `JAG - Batch Listener`), `scripts/stmt-watcher/`, `scripts/doc-import/`, `scripts/paper-inbox/`.
Full copies (with their `.env` files) in `C:\JAG\_ARCHIVE\retired-code-2026-11-30\JAG-Holdings-full-snapshot.tgz`, plus
the exported task XML. `JAG - Batch Listener` needed admin rights to unregister; it was gone by 2026-12-10 (not registered, no task file in
`C:\Windows\System32\Tasks`).

**VM cron to remove at deploy:** `cleanup-stale-statements.sh` deletes PENDING `fin_bank_statement_jobs` older than
7 days **and their uploaded files**. Nothing creates PENDING jobs any more, so it has nothing left to do, and it is the
one script that deletes statement files. Check for PENDING rows (and download their files) before deploying, then
take it out of the crontab.

### Local DB-backup pull — `scripts/db-backup-pull/pull-backups.ps1`
Scheduled task `JAG-DB-Backup-Pull`, daily 07:00. Pulls the VM's `/opt/jag/backups/<date>/` (DB dumps, MinIO bucket mirrors, `secrets.tar.gz`) plus the `jag_oracle*` SSH keys to `C:\Users\rober\JAG-DB-Backups\` (90-day retention), then `robocopy /MIR`s that to **`E:\JAG-DB-Backups` only**.
- **OneDrive mirror removed 2026-12-09** — Robert did not want backups in cloud storage (free 5 GB tier; the folder was ~4.7 GB). Do not re-add it. The OneDrive copy had also carried the private SSH keys and `secrets.tar.gz`.
- **E: was silently stale 2026-11-15 → 2026-12-09** (drive absent at 07:00, old script only logged a warning and skipped). Caught up manually 2026-12-09. The script now retries 10×30 s, logs `ERROR`, and exits 1 so Task Scheduler's Last Run Result shows it. Check `pull-backups.log` for `ERROR:` lines.
- **Hard time limit on every ssh/scp call (2026-12-10).** A run hung 8+ h on a one-line `test -f` over ssh, despite the keepalive options; the task (72 h limit, skips new runs while one is going) would have blocked the next days' pulls. Each call now goes through `Invoke-Remote`: quick commands 60 s, remote MinIO tar 600 s, copies 1800 s (a day is ~76 MB). On timeout the process tree is killed (`taskkill /T`, which also takes scp's child ssh), an `ERROR: ... timed out` line is logged, the run carries on with the next step, and it ends with exit 1. ssh/scp stderr is now logged on failure too.
- Not to be confused with the VM-side backup crons above (`backup-databases.sh`, `backup-minio-buckets.sh`, `backup-secrets.sh`) or the PropertyManager-WeeklyBackup task (a different project).

### GPS battery report — `scripts/gps-battery-report.js` (manual, read-only)
`node scripts/gps-battery-report.js` — one-off report of battery level and drain across the whole tracker fleet, read from the live `/api/v1/ims` GPS endpoints. Signs in through the browser (OAuth code + PKCE on the `jag-web` Keycloak client, callback on port 5174 so it can run beside the dev server on 5173); no stored password or token. Never writes anything. Not scheduled. Not to be confused with the VM cron `gps-battery-monitor.sh` above, which records battery levels hourly and sends the low-battery alerts.
