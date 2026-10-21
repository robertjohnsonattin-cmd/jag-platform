# UX review & ease-of-entry pass — 2026-10-21

> Why Robert rarely opens the platform, how it compares to best-in-class software in the same
> space, what was changed in this pass, and what's next. Frontend-only pass — no API or schema
> changes, no migrations.

## The diagnosis

The platform is complete on *capability* (22 modules, ~25k lines of UI) but expensive on
*every interaction*. Three things stood out:

1. **Nothing on the home screen asked anything of you.** The dashboard was a report —
   net worth, balances, KPI counts. On an ordinary day there was no reason to open it, and
   when something *did* need attention (a WhatsApp slip to confirm, rent late, an approval
   queued) it was three levels deep in a module.
2. **Every entry took too many steps.** Recording one expense was: Expenses → New → a
   10-field form with raw enum names (`OPERATING_EXPENSE`) → Save (as DRAFT) → open it →
   Submit → Approve → choose a debit *and* a credit GL account from long lists → Approve.
   That's the maker-checker workflow of a 50-person finance team, applied to one owner who is
   both the maker and the checker. Rent: Properties → Money → Rent → find the row → Record.
3. **Navigation was a flat list of 22 text links** — no icons, no grouping, no search, no
   favourites. On the phone it was a hamburger menu and nothing else.

Visually: generic slate-and-blue Tailwind defaults, monospace money figures (terminal look),
no brand identity, and `hover:bg-slate-750` used in several places — a colour Tailwind
doesn't have, so those hovers silently did nothing.

## Benchmark

What the best products in each space do that JAG didn't:

| Product (space) | Pattern worth stealing | JAG before | JAG now |
|---|---|---|---|
| **Linear, Notion, Raycast** (productivity) | `Ctrl+K` command palette: jump anywhere or start any action by typing 3 letters; single-key shortcuts | None | ✅ `Ctrl+K` / `/` palette over all modules, ~25 sub-tabs and all "New" actions; `E` `R` `N` shortcuts |
| **HubSpot, Odoo "My Activities", Monday "My Work"** (CRM/ERP) | Home is a *task queue*, not a report — "here is what needs you today" | Report only | ✅ **Needs you** list: slips to confirm, late rent, WA approvals, P1/P2 tickets, expenses awaiting approval, forgotten drafts, leases ending ≤60d, insurance renewals — each one tap from done |
| **Ramp, Expensify, QuickBooks mobile** (spend) | Capture in seconds; GL coding is *learned*, not chosen every time | 10 fields + 3 screens + 2 GL picks | ✅ Quick Expense: amount → what → category chip → **Save & post**. GL pair remembered per entity+category / entity+payment method |
| **Buildium, AppFolio** (property mgmt) | "Receive payment" from anywhere, tenant picked from what's actually due | 4 clicks deep | ✅ Quick Rent: who paid (late first) → amount pre-filled → Record |
| **Copilot Money, Monarch, Mercury** (finance UI) | Calm dark palette, proportional figures with tabular alignment, generous radius, one accent colour | Default slate/blue, monospace | ✅ Navy theme, Inter with tabular figures, gold JAG accent |
| **Any native mobile app** | Bottom tab bar + centre "+" in thumb reach; bottom-sheet forms; home-screen icon | Hamburger only, centred modals | ✅ Bottom bar with raised "+", bottom sheets, numeric keypad on amounts, installable PWA with long-press shortcuts |
| **Notion, Slack** | Pin what *you* use | — | ✅ Star any module to pin it to the top of the sidebar |

What the leaders do that JAG still doesn't (see **Next** below): receipt photo → auto-filled
expense (Ramp/Expensify), bank-feed categorisation rules (QuickBooks/Xero "bank rules"), push
notifications for the task queue, and per-user hiding of modules you never use (Odoo apps).

## What changed (this pass)

| Area | Change | File(s) |
|---|---|---|
| Theme | Slate scale redefined as navy-tinted neutrals (re-skins every existing screen at once); `gold-*` brand accent; `slate-750` now exists; Inter (self-hosted via `@fontsource-variable/inter`, no Google Fonts call) with tabular figures for `font-mono` money; quiet scrollbars; dark native date pickers | `src/index.css`, `src/main.tsx` |
| Shell | Grouped, icon-led sidebar (Overview / Money / Businesses / Operations / Personal & Family), collapsible to an icon rail, pin-to-top favourites; desktop top bar with search + gold **New**; phone bottom tab bar (Home · Properties · **+** · Finance · Menu) with safe-area padding | `src/layout/AppShell.tsx`, `src/lib/modules.ts` |
| Today | "Good morning" + Expense / Rent / Find tiles + **Needs you** queue at the top of Home; the old dashboard follows under "At a glance" | `src/components/home/TodayPanel.tsx`, `src/pages/Dashboard.tsx` |
| Quick Expense | One sheet; posts to the GL in one press when the GL pair is known; first-time guesses shown expanded with a "check these" warning — never posts silently on an unseen guess; resumes after a partial failure instead of duplicating | `src/components/quick/QuickExpenseDialog.tsx` |
| Quick Rent | Recordable periods only (UPCOMING/REMINDER_SENT/LATE). OCR-flagged slips and PARTIAL periods link to the Rent tab instead — OCR auto-send stays OFF per CLAUDE.md, and record-payment *overwrites* `paid_amount_ttd` so top-ups must be done where the earlier amount is visible | `src/components/quick/QuickRentDialog.tsx` |
| Search | Command palette with recents | `src/components/quick/CommandPalette.tsx` |
| Deep links | Finance now honours `?tab=`; Properties and Finance tab clicks write the URL so a repeat deep link to the same tab still fires | `src/pages/Finance.tsx`, `src/pages/Properties.tsx` |
| Install as app | `manifest.webmanifest` (standalone, navy theme colour) + Android long-press shortcuts → `/dashboard?quick=expense|rent|search` | `public/manifest.webmanifest`, `index.html` |
| Load time | Pages lazy-loaded: first-load JS 2.7 MB → 643 KB (207 KB gzip). Chunk-404 after a deploy triggers one automatic reload | `src/App.tsx`, `src/lib/lazyPage.ts` |

### Bugs fixed along the way

- **Foreign-currency expenses were booked at face value in TTD.** The full Expenses form sent
  `amount_ttd = amount` regardless of currency, so a US$100 expense was posted to the GL as
  TT$100. It now converts with the stored FX rate and sends `fx_rate_used`; Save is disabled if
  no rate exists. **Existing USD/EUR/GBP expenses created before this fix should be checked.**
- **Default dates were tomorrow after 8pm.** `new Date().toISOString().slice(0,10)` is UTC;
  Trinidad is UTC-4. Fixed in the Expenses form and the Rent Record-Payment modal via
  `localISODate()` (`src/lib/prefs.ts`). **62 other occurrences remain** across the app.

## Next (not done)

Roughly in order of how much they'd reduce friction:

1. **Receipt photo → expense.** Camera button in Quick Expense; Gemini (already used for
   listing price suggestions) reads amount/vendor/date. The pattern is already proven in the
   WhatsApp rent-slip OCR. Needs an API endpoint.
2. **A daily WhatsApp to Robert** with the Needs-you list (the WA Cloud API is live). Gets the
   app in front of you without remembering to open it.
3. **Bank rules** — "always categorise MASSY as Groceries → 6100": auto-coding on statement
   import, so transactions arrive pre-categorised.
4. **Fix the remaining 62 UTC date defaults** (mechanical: swap for `localISODate()`).
5. **Phone layouts for the big table screens** (Inventory 4.3k lines, JABCO, HR, CRM): card
   lists instead of side-scrolling tables.
6. **Hide modules you don't use** (per-user nav visibility) — 22 modules is a lot of noise if
   some are dormant.
7. **Decide the fate of `jag-mobile`** (the sideloaded Expo app, expense form only). The
   installable web app now covers that use case with less maintenance.
