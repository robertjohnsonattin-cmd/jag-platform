# JAG Integrated Business Platform — Claude Session Context

**Owner:** Robert Johnson-Attin | Barataria, Trinidad & Tobago
**Architecture:** v1.9 | **Current Phase:** ALL PHASES COMPLETE — in production | **Updated:** 2026-07-27 (session 49)

---

## DOCUMENTATION MAP — READ THE RIGHT FILE BEFORE ANSWERING

This file is the **index**. It holds what is true *now* and what you must never get wrong.
Detail lives in `docs/` and is **read on demand** — that keeps every session's starting
context small. Splitting happened 2026-07-27; nothing was deleted, only moved.

| If you are about to… | Read first |
|---|---|
| Answer "does feature X exist / how does X work" | **`docs/route-map.md`** (routes + UI), then grep the code |
| Add or look up a migration | **`docs/migrations.md`** (all five DBs) |
| Write a query, migration, or RLS policy | `docs/rules/db-rls.md` |
| Deploy, add an env var, or touch a container | `docs/rules/deploy-infra.md` |
| Touch uploads, presigned URLs, or streamed assets | `docs/rules/storage-minio.md` |
| Touch investments, insurance, net worth, doc extraction | `docs/rules/finance.md` |
| Touch leases, tenants, receipts, the tenancy chain | `docs/rules/properties.md` |
| Build any React component | `docs/rules/frontend.md` (theme tokens, `lib/modules.ts` registry, `localISODate`, phone patterns) |
| Rethink UX / ease of data entry, or wonder why the shell looks the way it does | `docs/ux-review-2026-10.md` |
| Change anything in the leasing / tenancy flow, or ask what is known broken in it | `docs/leasing-audit-2026-11.md` (findings 2026-11-24; the §2 bugs were fixed 2026-11-25, the rest is still open) |
| How the six Leasing tabs hand over (enquiry → viewing → application → lease → handover → renewal), and the plan to join them up | `docs/leasing-flow-audit-2026-12.md` (2026-12-11; **Phase 1 deployed 2026-12-12** — §4a) |
| Restructure how ownership, intake, deadlines or inventory capture work, or build a Planner/goals module | `docs/restructure-proposal-2026-12.md` (proposal; Robert's first answers 2026-12-10 in §5a — Planner first, tied to Google Calendar). **Planner v1 built 2026-12-10 (not deployed)** — `docs/route-map.md` → "Planner" |
| Write a new API route | `docs/rules/api-conventions.md` |
| Touch GPS / trackers / VMS | `docs/rules/vehicles-gps.md` |
| Touch Lifestyle, Biometrics, medical records, AI coach | `docs/rules/health-medical.md` |
| Work on the Android app | `docs/mobile-app.md` |
| Add or debug a cron job / local script | `docs/ops-scripts.md` |
| Add or change UI strings | `docs/i18n.md` |
| Find out how something came to be, or if a bug was already fixed | `docs/CHANGELOG.md` |
| Need the fuller blow-by-blow of one past piece of work than CHANGELOG gives | `docs/memory-archive/` (frozen 2026-07-27, read-only) |

**These are not optional reads.** A denial ("no such feature") or a design decision made
without opening the relevant file above is exactly how this project has repeatedly shipped
duplicate or broken work. When in doubt, read the file — it costs one tool call.

---

## PLATFORM STATUS

| Phase | Scope | Status |
|---|---|---|
| 0–5 | Infrastructure, all backend modules, security hardening | **COMPLETE** |
| 6 | Oracle Cloud production deployment, HTTPS auth | **COMPLETE** |
| 7 | React frontend (`jag-web/`) | **COMPLETE** |

**Production endpoints:**
- API: `https://api.jagcorporate.com/health/ready` → `{"status":"ready"}`
- Auth: `https://auth.jagcorporate.com`
- VM SSH: `ssh -i ~/.ssh/jag_oracle2 ubuntu@150.136.151.64`

---

---

## THREE GOLDEN RULES

1. **Enter Once** — no data entered twice across any module
2. **Same Language** — all inter-module communication uses the same data structures and APIs
3. **You Own Everything** — self-hosted, no vendor lock-in, no SaaS dependency

---

---

## TECH STACK (ALL LOCKED)

| Component | Choice |
|---|---|
| Database | PostgreSQL 18, five logical DBs, RLS + pgcrypto |
| Backend | Node.js / TypeScript strict mode |
| Containers | Docker + Docker Compose |
| Web server | Caddy + Let's Encrypt + Cloudflare DNS-01 wildcard certs |
| Auth | Keycloak 26.x (self-hosted), realm: `jag`, client: `jag-api` |
| Object storage | MinIO (self-hosted) |
| Frontend | React 18 + TypeScript + Vite + TailwindCSS + React Query + Keycloak JS adapter + react-i18next (en / zh-CN) + Recharts (charts, added session 48) + lucide-react icons + Inter (self-hosted via @fontsource, 2026-10-21) |
| AI | Gemini on the server (`lib/gemini.ts`, `GEMINI_MODEL`); Gemma 4 E4B in Ollama on the main Windows workstation (NOT Dell Inspiron) for PC intake |
| Observability | Loki + Grafana, 14-day retention, structured JSON logs |
| Migrations | node-pg-migrate on all five databases |

**Five logical databases:** `jag_core` / `jag_commercial` / `jag_entertainment` / `jag_family` / `jag_properties`

---

---

## ENGINEERING STANDARDS — APPLY TO ALL CODE (STD-01 through STD-13)

All are **HARD RULES** unless marked ARCHITECTURE. Violations are build defects, not style preferences.

| ID | Rule | Severity |
|---|---|---|
| STD-01 | **Module Isolation** — modules communicate via JAG Holdings API only; never write directly to another module's DB tables | HARD RULE |
| STD-02 | **RLS First** — tenant isolation enforced at PostgreSQL layer; app-layer filtering is second line of defence | HARD RULE |
| STD-03 | **Test First** — write a failing isolation/security test before coding any data-access feature | HARD RULE |
| STD-04 | **Migration First** — every schema change is a versioned node-pg-migrate file; never run raw SQL on production | HARD RULE |
| STD-05 | **API Versioning** — all endpoints at `/api/v1/`; breaking changes require `/api/v2/` | ARCHITECTURE |
| STD-06 | **Error Envelope** — all API responses: `{ success, data, error, code }`; no raw stack traces to clients | ARCHITECTURE |
| STD-07 | **No Secrets in Code** — all credentials in Oracle Vault / env vars; never in code or Compose files | HARD RULE |
| STD-08 | **Structured Logging** — every log event is JSON: `timestamp, entity, action, user_id, tenant_id, severity` | ARCHITECTURE |
| STD-09 | **TypeScript Strict** — `strict: true` in tsconfig.json; no `any` types | ARCHITECTURE |
| STD-10 | **Input Validation** — all API inputs validated with Zod schemas server-side before touching DB | HARD RULE |
| STD-11 | **Idempotent Financial Ops** — all financial writes carry idempotency keys; duplicate delivery never double-posts | HARD RULE |
| STD-12 | **Deploy Gate** — production only via automated deploy script; tests pass + migrations run + Robert sign-off | HARD RULE |
| STD-13 | **Expand-and-Contract Migrations** — columns/tables never renamed or dropped in a single cycle; use 5-step pattern | HARD RULE |

### STD-13 Five-Step Pattern (Expand-and-Contract)

| Step | Migration | Code |
|---|---|---|
| 1 — Expand | ADD new column (old stays) | No change |
| 2 — Dual-write | None | Write to BOTH columns |
| 3 — Backfill | Copy old → new for existing rows | No change |
| 4 — Read switchover | None | Read from new column only |
| 5 — Contract | DROP old column | No change |

---

---

## TOP GOTCHAS — THE ONES THAT KEEP RECURRING

Kept inline deliberately: these have each caused real production breakage more than once,
so they must not depend on remembering to open a file. Full detail is one `Read` away.

| Rule | Detail |
|---|---|
| `SELECT set_config($1,$2,true)` — **never** `SET LOCAL x = $1` (PG rejects parameterised SET) | `docs/rules/db-rls.md` |
| RLS policies must use `NULLIF(current_setting('app.x',true),'')::uuid` — bare `current_setting(...)::uuid` throws once a GUC has reverted to `''` | `docs/rules/db-rls.md` |
| Use `withTenantRLS` for `jag_commercial`/`jag_entertainment`/`jag_core`; `withOwnerRLS` for `jag_family`/`jag_properties`. UPDATE/DELETE on a bare connection silently affects **0 rows** | `docs/rules/db-rls.md` |
| **`req.user` does not exist anywhere in jag-api — always `req.rlsCtx.userId`.** Getting this wrong silently 401'd the entire tenancy module for 20+ sessions | `docs/rules/db-rls.md` |
| A new env var in `.env` does **nothing** until it is also listed in `docker-compose.yml`'s `environment:` block. Found broken **4 separate times**. `docker compose restart` does not pick up env changes — use `up -d --force-recreate` and verify with `docker exec <svc> printenv` | `docs/rules/deploy-infra.md` |
| API deploys ship `dist/` + `prod_modules/node_modules`, **not** `src/`. `npm run build:prod` first. Use `tar`-then-`scp`-single-file — `scp -r` on those paths silently stalls | `docs/rules/deploy-infra.md` |
| Presigned MinIO URLs must use the **public** endpoint client with `region` pinned; auth-gated streaming routes can never be a bare `<img src>`/`<a href>` (header-only auth → 401) | `docs/rules/storage-minio.md` |
| PG `numeric`/`decimal` arrive in Node as **strings** — always `parseFloat(String(v ?? 0))` before arithmetic | `docs/rules/db-rls.md` |
| `fin_investments.current_value_ttd` is **always TTD**. Divide by rate to display, multiply to save, never re-multiply when totalling | `docs/rules/finance.md` |
| Date-only values: parse Y/M/D manually — `new Date(iso).toLocaleDateString()` shifts back a day in Trinidad. Do **not** apply to real timestamps. Init date inputs with `.slice(0,10)` | `docs/rules/frontend.md` |
| Never name an arrow-function param `t` (shadows `useTranslation`); never use a translated string as a React key | `docs/i18n.md` |
| Migrations are **always applied manually** — nothing auto-applies on container start. Raw-psql migrations must be registered in `__migrations` by hand | `docs/migrations.md` |

---

## TENANT UUIDs

| Entity | UUID |
|---|---|
| JAG_HOLDINGS | `00000000-0000-0000-0001-000000000001` |
| JABCO | `00000000-0000-0000-0001-000000000002` |
| JAG_PROPERTIES | `00000000-0000-0000-0001-000000000003` |
| JAG_ENTERTAINMENT | `00000000-0000-0000-0001-000000000004` |
| JAG_FINANCE | `00000000-0000-0000-0001-000000000005` |
| DRAGONBRIDGE | `00000000-0000-0000-0001-000000000006` |
| NLCB | `00000000-0000-0000-0001-000000000007` |
| CONSOLIDATED (net worth) | `00000000-0000-0000-0000-000000000000` |
| Personal — Robert | `00000000-0000-0000-0001-000000000008` |
| Isabella Johnson-Attin | `00000000-0000-0000-0001-000000000009` |
| Phillip Ajack Johnson-Attin | `00000000-0000-0000-0001-000000000010` |
| Brian Johnson-Attin | `00000000-0000-0000-0001-000000000011` |
| Zhanghua Chang | `00000000-0000-0000-0001-000000000012` |
| Theresa Johnson-Attin | `00000000-0000-0000-0001-000000000013` |

**Note:** UUIDs 008–013 are personal/family owner entities used in `fin_accounts`, `fin_investments`, `fin_insurance_policies`, and `fin_mortgages_loans` (`owner_entity_id` grouping field only — no FK to tenants table, no RLS tenant scope, `jag_family` DB only).

---

---

## USER ACCOUNTS

### Robert (Owner)
| Field | Value |
|---|---|
| Email | `robertjohnsonattin@gmail.com` |
| Keycloak ID | `e58436eb-bcd9-40c4-95f6-251d77d0b001` |
| jag_core users.id | `95ca3f77-60ba-4a0f-af70-2832b247b525` |
| Role | Owner on all 7 tenants (JAG_HOLDINGS is default) |
| Keycloak realm roles | `default-roles-jag` |
| Token source | `https://auth.jagcorporate.com` (NOT localhost — issuer mismatch) |

### Wife (Emergency Designate — full read-only)
| Field | Value |
|---|---|
| Email | `zhanghuachang22@gmail.com` |
| Keycloak ID | `7b03b15d-f9e7-4000-8394-7e530d2ce35f` |
| jag_core users.id | `847d5964-302c-4513-b0c9-e54406c43e62` |
| Role | Auditor on JAG_HOLDINGS (auditor portal shows Robert's books) |
| Keycloak realm roles | `default-roles-jag`, `jag_auditor` |

### Brian
| Field | Value |
|---|---|
| Email | `brijohn929@gmail.com` |
| Keycloak ID | `566710e3-258c-4220-984c-bc1729417770` |
| jag_core users.id | `1b9f8e53-8f1e-4eb9-be81-83dc6d3f5670` |
| Role | Staff on NLCB (his own login); seed user `00000000-0000-0000-0002-000000000001` used by X-Act-As flow |
| Keycloak realm roles | `default-roles-jag`, `brian_portal` |
| Default tenant | NLCB (`00000000-0000-0000-0001-000000000007`) per `brian_portal_config` |

---

---

## KEY CREDENTIALS (VM / LOCAL)

| Resource | Value |
|---|---|
| SSH key | `~/.ssh/jag_oracle2` (jag_oracle does NOT work) |
| Keycloak admin | user `admin` — password ‹SECRETS VAULT›[^secrets] (via SSH tunnel to localhost:8080) |
| jag-api client secret | ‹SECRETS VAULT›[^secrets] |
| PG superuser | user `postgres` — password ‹SECRETS VAULT›[^secrets] |
| jag_app PG user | ‹SECRETS VAULT›[^secrets] |
| MinIO root | user `jag_minio_admin` — password ‹SECRETS VAULT›[^secrets] (admin only — console + mc) |
| MinIO jag_app | access key + secret ‹SECRETS VAULT›[^secrets] (scoped to 4 JAG buckets via `jag-app-buckets` policy) |
| MinIO audit token | stored in VM `.env` as `MINIO_AUDIT_TOKEN` — shared secret for MinIO→jag-api webhook |
| Gemini API key | stored in VM `.env` as `GEMINI_API_KEY` — used by listing.ts suggest-price endpoint |
| Gemini model | `GEMINI_MODEL=gemini-3.5-flash` in VM `.env` — change here to upgrade model without code deploy |
| Documenso owner account | `robertjohnsonattin@gmail.com` — password ‹SECRETS VAULT›[^secrets] (only needed to log into `sign.jagcorporate.com`'s dashboard directly, e.g. to manage the webhook; normal operation never surfaces this to tenants) |
| Documenso API key / webhook secret | stored in VM `.env` as `DOCUMENSO_API_KEY` / `DOCUMENSO_WEBHOOK_SECRET` |
| WhatsApp Cloud API token | stored in VM `.env` as `WHATSAPP_ACCESS_TOKEN` — permanent System User token (Meta Business Suite → System Users → jag-api), never expires |
| WhatsApp phone number 2FA PIN | `868-277-3726`'s Cloud API registration PIN — ‹SECRETS VAULT›[^secrets] (needed only if the number ever needs re-registering) |
| jag-cron-service client secret | stored in VM `/opt/jag/jag-infra/.cron-secrets` as `KC_CRON_CLIENT_SECRET` — Keycloak `client_credentials` secret for the dedicated cron automation client (see below) |

[^secrets]: **‹SECRETS VAULT›** — actual credential values are NOT stored in git (scrubbed 2026-06-24). Keep them in a password manager / the VM `/opt/jag/.env` only. Live values for the VM live in **`/opt/jag/jag-infra/.env`** — the file `docker compose` reads (found 2026-12-11: `/opt/jag/.env` is a separate, smaller file that compose does **not** read; values put only there never reach the containers); for admin creds use your password manager. **Note:** older git history (and several operational scripts) still embed some of these — the only complete remediation is to *rotate* the affected credentials (KC client secret, PG passwords, MinIO keys, keystore password). See OPEN ITEMS → "Secrets hygiene".

---

---

## ROLE MATRIX

| Role | Access |
|---|---|
| Owner | Full access — all entities, all data (Robert) |
| Domain Admin | Full CRUD within assigned entity |
| Operator / Staff | Scan, log, count, transfer — no delete, no valuations |
| Auditor | Read-only, export only |
| External Advisor | Time-limited scoped read/export, auto-expiry |
| Family Member — Emergency Designate | Full read-only all entities (Wife) |
| Brian | Separate portal — his entities only |
| System | API access only — scheduled jobs, integrations |

---

---

## BUSINESS ENTITIES

**CRITICAL:** BAR + Members Club = ONE merged module (JAG Entertainment Ops) with mandatory entity tag per transaction. Members Club is a **private social club** — NOT a regulated casino. No AML tags, no Gaming Commission export, no hash-chained audit log.

| Entity | Type | Phase |
|---|---|---|
| JABCO Limited | Civil engineering & contracting | 1B, 2 |
| JAG Properties | Property management | 2 |
| DragonBridge | China sourcing, forex, logistics | 3 |
| JAG Entertainment (BAR + Members Club) | F&B + private social club (merged) | 3 |
| JAG Finance | Consolidated wealth & banking | 1B/4 |
| IMS | Inventory & asset management | 1B+ |
| JAG CRM | Customer relationship management | 1B, 3, 4 |
| JAG Lifestyle | Personal loyalty & rewards tracker | 2–4 |
| JAG DocVault | Document management & e-signatures | 2 |
| JAG Succession Planning | Estate & access planning | 2 |
| Brian's Portal | Isolated family member portal | 3 |
| JAG Holdings | Central financial backbone / SSO | 1B/5 |
| JAG Plantations | Agricultural land | 7 |
| JAG Trading | POS retail | 7 |

---

---

## OPEN ITEMS

Only genuinely-open work lives here. Everything completed is in **`docs/CHANGELOG.md`**.

- **Planner v1 — DEPLOYED 2026-12-11 03:22 UTC** (merge `efac4d1` into `main`; Robert: "Deploy both"). Migration jag_family **042** applied first (dry run rolled back, then one transaction, registered). Live check: `/planner/week`, `/obligations`, `/calendar/status` answer signed-in; web bundle has the Planner page. Backups + rollback image `jag-api-rollback:2026-12-10-pre-planner` in `/opt/jag/backups/predeploy-2026-12-10b/`. **Google link LIVE since 2026-12-11:** Robert created the "JAG Planner" calendar and shared it with the service account; `GOOGLE_PLANNER_CALENDAR_ID` (the `…@group.calendar.google.com` id) and `GOOGLE_MAIN_CALENDAR_ID` (his Gmail) are in `/opt/jag/jag-infra/.env`. Verified live: week view read 52 main-calendar events; a test obligation created a recurring event in JAG Planner (RRULE correct) and deleting it cancelled the event — no test data left. The main calendar was already shared (edit) for `GOOGLE_CALENDAR_ID`. **Not checked:** a signed-in click-through on the live website. **Not in v1:** planner items in the morning brief (now possible since the brief is email), other modules' expiry dates. Detail: `docs/route-map.md` → "Planner".
- **Claude connector (MCP) — LIVE 2026-12-11.** Lets claude.ai list properties and read/add/update **scheduled** maintenance via `mcp.jagcorporate.com/mcp`, signing in through Keycloak. Runs inside jag-api (`MCP_ENABLED`). **Security fix bundled:** the API checked only the token issuer; `requireAuth()` now refuses `azp=claude-connector` and limits `azp=jag-mcp` to 6 maintenance routes. **DEPLOYED and switched on 2026-12-11 ~23:55 UTC** (Robert: "Deploy it"; merge `c091607` + fix `df288ba`). Backups in `/opt/jag/backups/predeploy-2026-12-11-mcp/` (.env, Caddyfile, compose, Keycloak realm export) + image `jag-api-rollback:2026-12-11-pre-mcp`. Setup script ran: scopes, clients `jag-mcp`/`claude-connector` (optional scopes trimmed to the two maintenance ones + `offline_access`), proxied DNS A `mcp.jagcorporate.com`, `MCP_CLIENT_SECRET` + `MCP_ENABLED=true` in `/opt/jag/jag-infra/.env`. **Live test** (jag-cron-service temporarily given the two scopes, removed after): 10 properties, 71 active tasks due Dec–Jan, add + update worked, test task deleted; swapped token 403 on /tenants, /finance/accounts and DELETE, 200 on maintenance. **Bug found live and fixed:** Keycloak reached at http://keycloak:8080 reports issuer `http://auth.jagcorporate.com:8080`, so the token exchange failed; the connector now sends X-Forwarded-Proto/Host/Port. **Still to do (Robert, ~2 min):** add the connector in claude.ai (URL `https://mcp.jagcorporate.com/mcp`, Client ID `claude-connector`) and sign in — his own passkey sign-in through Claude is not yet tested. Detail: `docs/claude-connector.md`.
- **Chat consolidation 2026-12-10 — loose ends gathered from 23 archived Claude chats** (all their code was already merged into `main` and pushed; the "JAG — Main" chat is now the one pinned JAG chat). Still open:
  - **E: mirror of the DB backups is stale** — E: was unplugged on 2026-12-10 (the hung pull that day is fixed: hard time limits, see `docs/CHANGELOG.md`). Plug E: in before a 07:00 run, or run `pull-backups.ps1` by hand with it connected. Log: `%USERPROFILE%\JAG-DB-Backups\pull-backups.log`.
  - **Rotate the `jag_oracle2` SSH key** — the private key and `secrets.tar.gz` sat in OneDrive until 2026-12-09; OneDrive's recycle bin keeps them up to 30 days. Robert's call.
  - **Chavais Uche Peter Joseph** — in Apt A (4 Skinner Terrace) since 1 Dec 2026; deposit + first month paid (Robert, 2026-12-12). **Tenant record + DRAFT lease created 2026-12-12** via Applications → Set up lease: 1 Dec 2026 → 30 Nov 2027, TT$2,800/month, deposit 2,800, due 1st, late fee 5% after 4 days. **Sent for e-signature 2026-12-12 02:20 UTC** (Documenso submission 14; WhatsApp link to his phone). That send also WhatsApped him the automatic **move-in payment request (TT$5,600) although he had already paid** — the send flow has no "already paid" option; Robert to tell him to ignore it. Still to do: both signatures, then his two emergency contacts (Robert: add after he signs), then **Record move-in payment** on the lease (deposit + December rent) — that creates his rent months; until then no rent bills or reminders exist for him.
  - **`unit-status-routes.test.ts` posted unsigned WhatsApp messages**, which the now-mandatory signature check refuses. Fixed and merged into `main` 2026-12-10 (signs with a fake secret, mounts the webhook with the raw body as `index.ts` does). Compiles; **not yet run against the test DB** (it needs `DATABASE_URL_PROPERTIES`; CI skips it). Run it there next time the integration tests run.
  - **2027 restructure proposal partly decided** — `docs/restructure-proposal-2026-12.md` §5a (2026-12-10): Planner first, tied to Google Calendar; inventory as proposed plus a sell list, kitchen supplies and bar reorder levels; email: read each mailbox in place + triage (no forwarding of all mail). Planner v1 now built (life areas and statement day 5th as proposed; see the Planner item above). Still open: which email addresses/providers and family consent, Parties people, server-vs-local reading.

- **Leasing audit (2026-11-24): everything in its §2 (the 8 live bugs and the smaller items) is fixed and DEPLOYED 2026-11-25** (commit `eed13c7`, pushed; API + frontend, no migration).
  - Tenant-facing rent crons moved to 08:00–09:00 TT on the VM (2026-11-25; `docs/ops-scripts.md`). `rent-arrears-escalation.sh` is installed (`30 9 * * *`).
  - **Expect after deploy:** the morning brief's late count rises, because every unpaid month past due is now LATE. The first escalation run may also queue approvals for months 7–20 days overdue; review them before approving.
  - **Lease lifecycle (§4.1, Phase A): built and tested 2026-11-25, committed 2026-11-30 (`c2b150a`), **DEPLOYED 2026-12-10** (migration 067 applied first; the one live lease stayed ACTIVE).** Detail: `docs/CHANGELOG.md`.
  - **One unit status (§4.3, Phase B): built and tested 2026-11-26, committed with Phase A, DEPLOYED 2026-12-10.** No migration of its own. It removes the automatic listing when a move-out checklist is completed.
  - **Found 2026-11-26:** handover `completed_at` was never set, so the welcome pack never sent; **fixed 2026-12-09** (Mark complete button, DEPLOYED 2026-12-10). The WhatsApp webhook now rejects unsigned requests (403), **DEPLOYED 2026-12-10**. Detail: `docs/CHANGELOG.md`.
  - **Still open:** renewal offers (§3.11), the rent ledger (§4.2), and the rest of §3–§6.
  - **Leasing hand-offs Phase 1 — DEPLOYED 2026-12-12 ~01:55 UTC (merge `2fb1cca`; Robert: "Merge it into main and deploy").** Migration jag_properties **068** applied first (dry run rolled back, then one transaction, registered). Backups + image `jag-api-rollback:2026-12-11-pre-leasing` in `/opt/jag/backups/predeploy-2026-12-11-leasing/`. Signed-in click-through done 2026-12-12; the one bug it found (duplicate lease for an applicant already let the unit) fixed and deployed (`f42008d`). One-step Approve & set up lease, actionable Leases tab, ENTRY checklist on signing, Handover "Coming up", renewals 90 days out, stale enquiries closed at 30 days (**first run closes 23**). Phase 2 (Leasing board, prospect file) not started. **On hold (Robert):** the 23 tenants without leases. Detail: `docs/leasing-flow-audit-2026-12.md` §4a.
  - **Landlord Business Surcharge Q4 is due 31 Dec 2026.**
  - Detail: `docs/leasing-audit-2026-11.md`

- **Intake consolidation + Paper Inbox — DEPLOYED 2026-12-10** (commits `683ad10` + `1532bea`; migration jag_family 041 applied; `cleanup-stale-statements.sh` removed from the VM crontab, old crontab saved in `/opt/jag/backups/predeploy-2026-12-10/`). **First real run of `send-to-jag.bat` on the PC still to do.** Paper now comes in two ways only: `C:\JAG\_INTAKE` on the PC (digital-os pipeline, Gemma 4 in Ollama; sends to JAG via `digital-os/tools/jag_post.py`) and Finance → Paper Inbox on the phone/web (Gemini). Migration jag_family **041** must be applied before the API deploy; check for PENDING statement/document jobs first. Detail + deploy order: `docs/CHANGELOG.md`; how it fits: `docs/rules/finance.md` → "How financial paper gets into JAG".

- **Workflow audit 2026-12-09 — 6 broken screens fixed, DEPLOYED 2026-12-10 (commit `1532bea`):** Vehicles Maintenance + Compliance tabs (rebuilt to the real API), DragonBridge invoice Issue/Pay, Insurance Mark paid, HR Performance, property document Download, handover Mark complete. Same day: added intercompany **Post / Eliminate** and insurance claim **status + Settle** buttons, NLCB **Expenses** tab, DragonBridge **shipment panel** (status, orders, customs, Clear customs) + quote **Expire**, and a Reconciliations-tab crash fix (all not deployed; two API changes: settled claims can't change status, shipments can't be set CLEARED except via Clear customs). Then the remaining screenless actions: edit/switch-off for NLCB games/scratch games/billers, DragonBridge pricing tiers, GL accounts; JABCO **Schedule** tab (Gantt) + inspection edit; vehicle compliance file upload/view. More API changes: Gantt PATCH scoped to its project, compliance PATCH takes `object_key` (key must belong to the vehicle), SMS broadcast no longer fakes "sent" or uses a placeholder number, `send-lease-signed` no-op removed. Review queue / SMS / WhatsApp buttons deliberately left without screens (reasons in CHANGELOG). Detail: `docs/CHANGELOG.md`.

- **WebAuthn device registration (Brian, Wife)** — PENDING; each needs an in-person browser session at `https://auth.jagcorporate.com/realms/jag/account`; no fingerprint reader required — Windows Hello PIN works on any Windows 10/11 machine

- **Local AI model** — the only one is **Gemma 4 E4B (`gemma4:e4b`) in Ollama** (since 2026-11-30), used by the digital-os `_INTAKE` pipeline. `llava`, `llama3.2` and `llama3.2-vision` were removed (llava misread a test receipt's total 10×); LM Studio was uninstalled 2026-12-01 (its settings files kept in the 2026-11-30 retired-code archive). Server-side reading is Gemini via `jag-api/src/lib/gemini.ts`.

- **JAG Plantations / JAG Trading** — future phases; placeholder pages exist in frontend

- **Leases (B3)** — PENDING: all leases expired; need monthly rent amounts per unit from Robert to create new leases (moved from above, still outstanding)

- **Unit listing content** — IN PROGRESS: 25 units all VACANT; Apt C1 (45 Eleventh Street) fully listed 2026-07-06 as the first real end-to-end listing (photos, description, rent, utilities, public booking link) — see "Tenancy listing pipeline" below for the infra work this uncovered. Remaining 24 units still need photos/descriptions/rent/utilities filled in manually. Since session 52 the whole backlog is visible in one screen at **Properties → Portfolio → Units** (filter "needs listing content only"), with the same Listing button — no longer property-by-property.

- **Money Manager reconciliation import** — IN PROGRESS (2026-08-01): the "second Excel report" is identified — `Extracted_Assorted_Bills_Analysis Final Master.xlsx`, a ~1,270-row itemized extraction of the `Assorted Bills_N.pdf` scan backlog. MM Excel (`Money Manager_7-31-26.xlsx`, 5,933 rows, 2008–2026) vs Bills sheet matched/deduped down to a working file `...(deduped3).xlsx` (1,076 rows); 427 rows confirmed already in MM, ~649 rows (~$2.07M TTD) still candidate net-new, not yet resolved — see `docs/CHANGELOG.md` for full method and open questions (trip-itemization aggregation pattern, two unresolved same-day/same-vendor near-dupes). **Bank statements not yet added** — Robert to drop them in `C:\Users\rober\Desktop\Bills\` (or specify location) before the three-way merge can finish. `scripts/mm-import/` still not built — no fin_transactions writes yet, everything so far is Excel-only staging. 54 existing Scotia rows will be enriched not duplicated; RBC eSavings (`ffa985f6`, last4 3841, $53,755.57 TTD opening balance) and RBC Rewards Visa Platinum (`077b8014`, last4 0512) accounts already created in JAG; Cash account still needs creating.

- **UX / ease-of-entry pass — DEPLOYED 2026-10-21** (frontend only, Robert signed off; not yet committed — deployed with `--no-commit`): new shell, Ctrl+K search, Quick Expense / Quick Rent, "Needs you" home, phone bottom bar, PWA. Pre-deploy testing used mock data only — watch the first live Quick Expense / Quick Rent saves. Also check pre-existing **non-TTD expenses**: the old form booked `amount_ttd = amount` (no FX conversion). Detail + next steps: `docs/ux-review-2026-10.md`.

- **Morning brief → EMAIL instead of WhatsApp — DEPLOYED 2026-12-11 03:22 UTC** (merge `dd29bd6`; Robert: "email it and turn off the paid WhatsApp"). WhatsApp is no longer called for the brief. **LIVE and sending since 2026-12-11 03:34 UTC:** Robert set a Gmail app password; `SMTP_USER` / `SMTP_PASS` / `OWNER_BRIEF_EMAIL` are in `/opt/jag/jag-infra/.env` (first written to `/opt/jag/.env` by mistake, moved; `.env` backup in `/opt/jag/backups/predeploy-2026-12-10b/`, mode 600). Forced test via `daily-brief.sh` → `sent:true, via:email`; arrived in Gmail ("JAG brief, Thu, 10 Dec: 4 things need you"). If Robert changes that Google password, the app password dies and the brief gets 503 `BRIEF_SEND_FAILED` — make a new one. Template `jag_owner_daily_brief` is unused now (leaving it on Meta costs nothing). **Other owner alerts still on paid WhatsApp templates:** `jag_adv_new_listing_v2`, `jag_adv_stale_alert`, `jag_mnt_sla_breach`, `jag_onb_welcome_pack` (to the manager) — could move to email, Robert's call. **Also found:** three older routes still return 502, which Cloudflare swallows (`paper-inbox.ts:261`, `listing.ts:289`, `wa-inbox.ts:229`) — should be 503. Detail: `docs/route-map.md` → "Bank rules · receipt scan · morning brief".

- **Finance → Transactions needs free-text search** — noted 2026-08-01 during the Money Manager reconciliation work above: `TransactionsPanel.tsx` already has date-range/category/entity filters against `fin_transactions`, but no text search on `merchant_name`/`description`/`notes`. Worth adding once the reconciled data actually lands in the table — a filtered-but-unsearchable multi-thousand-row transaction list is of limited use.

- **WhatsApp rent-payment-slip OCR — auto-send is intentionally OFF** (built 2026-07-30, not yet deployed): every OCR'd slip requires Robert to confirm in Tenant → Rent before the receipt is sent — no auto-posting, however confident the read. Robert: "only until I gain confidence on the process and the correctness of the OCR reading." Do not flip this to auto-send without being asked — see `docs/rules/properties.md`

- **`jag_rent_partial_payment` WhatsApp template landlord-line fix — submitted, awaiting Meta re-approval** (2026-07-30): edited via Graph API to add "Received by Robert Johnson-Attin, Landlord. — JAG Properties" (same 7 vars, no code change needed) — now `status: PENDING`. Until it re-approves, a partial-payment confirm will silently fail to send that WhatsApp receipt (logged `WA_PARTIAL_FAILED`); the rent-period record itself still saves fine. Check status: `GET /{WABA}/message_templates?fields=name,status` (WABA `1345040596988860`), template id `3105938422939335`. No action needed once it flips to APPROVED — nothing to re-deploy.

---

---

## LOCKED ARCHITECTURE DECISIONS (do not re-propose)

- PostgreSQL 18, five logical DBs, cross-DB via `postgres_fdw` in JAG Holdings only
- Docker + Docker Compose
- Caddy + Let's Encrypt + Cloudflare DNS-01 (NOT Duck DNS)
- Keycloak 26.x, realm `jag`, client `jag-api`, mappers `jag_user_id` + `jag_tenant_id`
- Finance Option B — accounts scoped per entity via `owner_entity_id`
- Ollama on main Windows workstation only (NOT Dell Inspiron)
- Succession activation — parallel Co-Owner to wife's account; Robert's Owner account is NEVER programmatically demoted
- Offline-critical: BAR cash logging, JABCO site diary, IMS barcode scanning
- STD-13 Expand-and-Contract for all destructive schema changes
- `jag-web/` served as Caddy static files — NOT a separate Docker container

---

---

## KEEPING THIS FILE SMALL — MANDATORY ROUTING RULE

CLAUDE.md reached 226 KB (~80k tokens loaded into *every* session) because completed work
kept accumulating here. It was split on 2026-07-27. To stop it regrowing, every session
must route new documentation to the right file:

| What you are writing | Where it goes |
|---|---|
| A new route, panel, or module | one row in **`docs/route-map.md`** |
| A new migration | one row in **`docs/migrations.md`** (the moment the file is created) |
| A newly-learned gotcha / implementation rule | the matching **`docs/rules/*.md`** |
| A bug post-mortem, session narrative, or "what we did" writeup | **`docs/CHANGELOG.md`** |
| An item that just got finished | move the full write-up to **`docs/CHANGELOG.md`** and delete it from OPEN ITEMS here |
| Something genuinely open, or a rule that must never be missed | **here**, kept short |

**Do not paste session narratives into CLAUDE.md.** This file should stay roughly flat in
size. If an edit to CLAUDE.md would add more than a few lines, it almost certainly belongs
in `docs/` with a pointer here instead.

Registration is still not optional and still not the same step as "deploy it" — it just
lands in `docs/` now. When adding a migration, grep the **entire** table in
`docs/migrations.md` for that DB to confirm no numbered file is missing an entry; a skipped
number is exactly how features go undocumented for weeks. If a feature's name could collide
with a similarly-named one elsewhere (e.g. "maintenance" exists in Properties tickets,
Properties scheduled maintenance, *and* Inventory/VMS PM schedules — same for "insurance",
"tracking", "documents"), say so explicitly in the entry.

---

## WHAT CLAUDE MUST DO EVERY SESSION

- Apply STD-01 through STD-13 to every line of code
- Never re-propose locked architecture decisions
- Write node-pg-migrate files for every schema change — never raw SQL on production
- Use `SELECT set_config($1, $2, true)` for PG session variables — NEVER `SET LOCAL x = $1`
- Declare new Keycloak attributes in User Profile schema before setting them
- Include idempotency keys on all financial write endpoints
- Write `pending_events` outbox entries within the same transaction as financial events
- Scope all DB queries with correct owner/tenant — no cross-DB queries without `postgres_fdw` through JAG Holdings
- Use Keycloak JWT claims for role — never trust application-layer role claims alone
- Add `last_modified_at` + `last_modified_by` to all shared master record tables
- For API changes: `npm run build:prod` FIRST, then SCP `dist/`, then docker rebuild. If new npm packages were added, also run `node scripts/prod-install.js` and re-SCP `prod_modules/` — the Dockerfile copies `prod_modules/node_modules` not the host's `node_modules`
- For frontend changes: `npm run build` in `jag-web/`, then SCP `dist/` to VM
- **i18n**: never use `t` as an arrow-function parameter name in any component (shadows `useTranslation` `t`); never use translated strings as React list keys
- New modules: build in English first, translate as a batch when complete — missing keys degrade gracefully
- End every session with a handoff note
- **Feature registration is not optional, and it's not the same step as "deploy it."** Register into `docs/route-map.md` / `docs/migrations.md` the moment the file is created — see the routing rule section above for the full procedure.
- **Before answering "does feature X exist" or "how does X work," read `docs/route-map.md` and `docs/migrations.md`, then grep the codebase.** Never answer from recall alone — the docs have known gaps, so treat a denial as provisional until verified against actual code.
- **Keep CLAUDE.md flat.** Route new writeups to `docs/` per the routing rule above; move finished OPEN ITEMS to `docs/CHANGELOG.md`.
