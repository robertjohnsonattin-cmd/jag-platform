-- jag_family — Migration 042: Planner v1 (goals, recurring obligations, weekly review)
-- Run against jag_family as postgres (creates tables, grants to jag_app). Additive only
-- (STD-13 step 1 — no renames/drops).
--
-- Restructure proposal §2.4 (docs/restructure-proposal-2026-12.md), Robert's go-ahead 2026-12-10:
-- the Planner is built first and tied to Google Calendar. Three parts:
--
--   1. Goals          plan_goals + plan_goal_targets — a year's goals per life area and
--                     (optionally) per party, each split into quarterly targets that are
--                     ticked or given a number by hand.
--   2. Obligations    plan_obligations + plan_obligation_checks — the recurring deadlines
--                     no other module holds (statement checklist, tax filings, bills,
--                     licence renewals). The rule (frequency + anchor_date) is stored once;
--                     due dates are computed in lib/planner.ts. A check row records that one
--                     due date was done or skipped. Each obligation is mirrored to the
--                     "JAG Planner" Google calendar as ONE recurring all-day event
--                     (gcal_event_id); ticking a due date off does not touch the calendar.
--   3. Weekly review  plan_weeks + plan_week_focus — notes / reviewed_at per week (Monday)
--                     and the week's top three.
--
-- party_id: whose goal / obligation it is. Holds one of the owner_entity_id UUIDs already
-- used by Finance (00000000-0000-0000-0001-0000000000NN, 001–013 — see jag-web
-- lib/entities.ts). No FK and no table behind it yet: the Parties register (proposal §2.1)
-- will give these UUIDs a table without changing them. NULL = not tied to anyone.
--
-- Repeating obligations must fall on day 1–28 of the month, so the date maths here and
-- Google's RRULE (BYMONTHDAY) agree every month — Google skips months that lack day 29–31.
--
-- Not to be confused with: HR performance goals (jag_commercial hr_*), the Lifestyle fitness
-- coach goals, the lease/insurance/vehicle expiry dates other modules hold (they join the
-- Planner later, in the read-only obligations calendar, proposal §2.4 item 1), or the
-- JABCO project Schedule (Gantt) tab.

-- ── Goals ─────────────────────────────────────────────────────────────────────

CREATE TABLE plan_goals (
  id                UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id          UUID          NOT NULL,
  year              SMALLINT      NOT NULL CHECK (year BETWEEN 2020 AND 2100),
  life_area         VARCHAR(12)   NOT NULL CHECK (life_area IN
                      ('BUSINESS','FINANCE','HEALTH','FAMILY','GROWTH','HOBBIES','HOME_ADMIN')),
  party_id          UUID,
  title             VARCHAR(200)  NOT NULL CHECK (length(btrim(title)) > 0),
  why               VARCHAR(1000),
  status            VARCHAR(8)    NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','DONE','DROPPED')),
  sort_order        INT           NOT NULL DEFAULT 0,
  created_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  last_modified_at  TIMESTAMPTZ   NOT NULL DEFAULT now(),
  last_modified_by  UUID
);

CREATE INDEX idx_plan_goals_owner_year ON plan_goals (owner_id, year, life_area, sort_order);

CREATE TABLE plan_goal_targets (
  id                UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id          UUID          NOT NULL,
  goal_id           UUID          NOT NULL REFERENCES plan_goals(id) ON DELETE CASCADE,
  quarter           SMALLINT      NOT NULL CHECK (quarter BETWEEN 1 AND 4),
  title             VARCHAR(300)  NOT NULL CHECK (length(btrim(title)) > 0),
  -- Optional number to reach ("units let: 6 of 10"). Both NULL = a plain tick-box target.
  target_value      NUMERIC(14,2) CHECK (target_value IS NULL OR target_value > 0),
  current_value     NUMERIC(14,2) CHECK (current_value IS NULL OR current_value >= 0),
  unit              VARCHAR(30),
  is_done           BOOLEAN       NOT NULL DEFAULT false,
  done_at           TIMESTAMPTZ,
  sort_order        INT           NOT NULL DEFAULT 0,
  created_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  last_modified_at  TIMESTAMPTZ   NOT NULL DEFAULT now(),
  last_modified_by  UUID,
  CONSTRAINT plan_goal_targets_done_at CHECK (is_done = (done_at IS NOT NULL))
);

CREATE INDEX idx_plan_goal_targets_goal ON plan_goal_targets (goal_id, quarter, sort_order);

-- ── Recurring obligations ─────────────────────────────────────────────────────

CREATE TABLE plan_obligations (
  id                UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id          UUID          NOT NULL,
  title             VARCHAR(200)  NOT NULL CHECK (length(btrim(title)) > 0),
  category          VARCHAR(10)   NOT NULL CHECK (category IN ('STATEMENT','TAX_FILING','BILL','RENEWAL','OTHER')),
  party_id          UUID,
  frequency         VARCHAR(9)    NOT NULL CHECK (frequency IN ('ONCE','MONTHLY','QUARTERLY','YEARLY')),
  -- First due date. Its day-of-month is the due day for every repeat; for QUARTERLY and
  -- YEARLY its month fixes which months.
  anchor_date       DATE          NOT NULL,
  end_date          DATE,
  notes             VARCHAR(1000),
  -- Set when the row was generated from a fin_accounts row (statement checklist), so
  -- generating again adds only what is missing. NULL for obligations typed in by hand.
  source_type       VARCHAR(16)   CHECK (source_type IS NULL OR source_type IN ('FIN_ACCOUNT')),
  source_id         UUID,
  is_active         BOOLEAN       NOT NULL DEFAULT true,
  -- Mirror in the "JAG Planner" Google calendar (GOOGLE_PLANNER_CALENDAR_ID).
  gcal_event_id     VARCHAR(255),
  gcal_synced_at    TIMESTAMPTZ,
  gcal_error        VARCHAR(500),
  created_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  last_modified_at  TIMESTAMPTZ   NOT NULL DEFAULT now(),
  last_modified_by  UUID,
  CONSTRAINT plan_obligations_repeat_day CHECK (frequency = 'ONCE' OR EXTRACT(DAY FROM anchor_date) <= 28),
  CONSTRAINT plan_obligations_end_after CHECK (end_date IS NULL OR end_date >= anchor_date),
  CONSTRAINT plan_obligations_source_pair CHECK ((source_type IS NULL) = (source_id IS NULL))
);

CREATE INDEX idx_plan_obligations_owner ON plan_obligations (owner_id, is_active, anchor_date);
CREATE UNIQUE INDEX uq_plan_obligations_source ON plan_obligations (owner_id, source_type, source_id)
  WHERE source_id IS NOT NULL;

CREATE TABLE plan_obligation_checks (
  id                UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id          UUID          NOT NULL,
  obligation_id     UUID          NOT NULL REFERENCES plan_obligations(id) ON DELETE CASCADE,
  due_date          DATE          NOT NULL,
  status            VARCHAR(7)    NOT NULL CHECK (status IN ('DONE','SKIPPED')),
  note              VARCHAR(500),
  checked_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  checked_by        UUID,
  CONSTRAINT plan_obligation_checks_uniq UNIQUE (obligation_id, due_date)
);

CREATE INDEX idx_plan_obligation_checks_owner ON plan_obligation_checks (owner_id, due_date);

-- ── Weekly review ─────────────────────────────────────────────────────────────

CREATE TABLE plan_weeks (
  id                UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id          UUID          NOT NULL,
  week_start        DATE          NOT NULL CHECK (EXTRACT(ISODOW FROM week_start) = 1),  -- Monday
  notes             VARCHAR(4000),
  reviewed_at       TIMESTAMPTZ,
  created_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  last_modified_at  TIMESTAMPTZ   NOT NULL DEFAULT now(),
  CONSTRAINT plan_weeks_owner_week_uniq UNIQUE (owner_id, week_start)
);

CREATE TABLE plan_week_focus (
  id                UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id          UUID          NOT NULL,
  week_start        DATE          NOT NULL CHECK (EXTRACT(ISODOW FROM week_start) = 1),
  position          SMALLINT      NOT NULL CHECK (position BETWEEN 1 AND 3),
  title             VARCHAR(200)  NOT NULL CHECK (length(btrim(title)) > 0),
  is_done           BOOLEAN       NOT NULL DEFAULT false,
  done_at           TIMESTAMPTZ,
  created_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  last_modified_at  TIMESTAMPTZ   NOT NULL DEFAULT now(),
  CONSTRAINT plan_week_focus_slot_uniq UNIQUE (owner_id, week_start, position),
  CONSTRAINT plan_week_focus_done_at CHECK (is_done = (done_at IS NOT NULL))
);

-- ── RLS: owner isolation on every table ───────────────────────────────────────

ALTER TABLE plan_goals             ENABLE ROW LEVEL SECURITY;
ALTER TABLE plan_goal_targets      ENABLE ROW LEVEL SECURITY;
ALTER TABLE plan_obligations       ENABLE ROW LEVEL SECURITY;
ALTER TABLE plan_obligation_checks ENABLE ROW LEVEL SECURITY;
ALTER TABLE plan_weeks             ENABLE ROW LEVEL SECURITY;
ALTER TABLE plan_week_focus        ENABLE ROW LEVEL SECURITY;

CREATE POLICY plan_goals_owner ON plan_goals
  USING      (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid)
  WITH CHECK (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid);
CREATE POLICY plan_goal_targets_owner ON plan_goal_targets
  USING      (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid)
  WITH CHECK (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid);
CREATE POLICY plan_obligations_owner ON plan_obligations
  USING      (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid)
  WITH CHECK (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid);
CREATE POLICY plan_obligation_checks_owner ON plan_obligation_checks
  USING      (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid)
  WITH CHECK (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid);
CREATE POLICY plan_weeks_owner ON plan_weeks
  USING      (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid)
  WITH CHECK (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid);
CREATE POLICY plan_week_focus_owner ON plan_week_focus
  USING      (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid)
  WITH CHECK (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON
  plan_goals, plan_goal_targets, plan_obligations, plan_obligation_checks, plan_weeks, plan_week_focus
  TO jag_app;
