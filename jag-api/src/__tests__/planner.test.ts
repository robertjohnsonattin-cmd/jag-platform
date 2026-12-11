/**
 * STD-03 — Planner v1 (jag_family migration 042, lib/planner.ts, routes/planner).
 *
 * Part 1 — UNIT tests for the date maths. Always run, no database needed.
 * Part 2 — INTEGRATION tests: owner isolation (RLS) on all six plan_* tables, the
 *          one-check-per-due-date rule, the day 1–28 rule for repeats and the one
 *          generated obligation per Finance account. Skipped unless DATABASE_URL_FAMILY is set.
 *
 * To run the integration part (after applying 042 to a NON-production database), as jag_app:
 *   DATABASE_URL_FAMILY=postgresql://jag_app:pw@localhost:5432/jag_family npm test -- planner
 *
 * Data isolation: fixed UUIDs in the 'c6000000-*' range, deleted in afterAll.
 * NEVER run against a production database.
 */

import { Pool, type PoolClient } from 'pg';
import { withOwnerRLS, type RLSContext } from '../middleware/rls';
import {
  dueDatesBetween, rruleFor, mondayOf, quarterOf, dueState, repeatDayOk, isISODate,
  addDays, nextMonthlyDay, statementTitle, ttToday,
} from '../lib/planner';

// ── Part 1: date maths ───────────────────────────────────────────────────────

describe('planner — due dates', () => {
  it('ONCE: only the anchor, and only inside the window', () => {
    const r = { frequency: 'ONCE' as const, anchor_date: '2027-03-31', end_date: null };
    expect(dueDatesBetween(r, '2027-03-01', '2027-03-31')).toEqual(['2027-03-31']);
    expect(dueDatesBetween(r, '2027-04-01', '2027-12-31')).toEqual([]);
  });

  it('MONTHLY: same day every month, across a year end', () => {
    const r = { frequency: 'MONTHLY' as const, anchor_date: '2026-11-05', end_date: null };
    expect(dueDatesBetween(r, '2026-12-01', '2027-02-28')).toEqual(['2026-12-05', '2027-01-05', '2027-02-05']);
  });

  it('MONTHLY: nothing before the anchor, window far in the future is still exact', () => {
    const r = { frequency: 'MONTHLY' as const, anchor_date: '2027-01-05', end_date: null };
    expect(dueDatesBetween(r, '2026-01-01', '2027-01-31')).toEqual(['2027-01-05']);
    expect(dueDatesBetween(r, '2031-06-06', '2031-07-05')).toEqual(['2031-07-05']);
  });

  it('QUARTERLY: every third month from the anchor month', () => {
    const r = { frequency: 'QUARTERLY' as const, anchor_date: '2027-03-28', end_date: null };
    expect(dueDatesBetween(r, '2027-01-01', '2027-12-31')).toEqual(['2027-03-28', '2027-06-28', '2027-09-28', '2027-12-28']);
  });

  it('YEARLY: once a year on the anchor day', () => {
    const r = { frequency: 'YEARLY' as const, anchor_date: '2027-04-15', end_date: null };
    expect(dueDatesBetween(r, '2027-01-01', '2029-12-31')).toEqual(['2027-04-15', '2028-04-15', '2029-04-15']);
  });

  it('end_date stops the series (inclusive)', () => {
    const r = { frequency: 'MONTHLY' as const, anchor_date: '2027-01-10', end_date: '2027-03-10' };
    expect(dueDatesBetween(r, '2027-01-01', '2027-12-31')).toEqual(['2027-01-10', '2027-02-10', '2027-03-10']);
  });

  it('repeats must be on day 1–28; a one-off may be any day', () => {
    expect(repeatDayOk({ frequency: 'MONTHLY', anchor_date: '2027-01-28' })).toBe(true);
    expect(repeatDayOk({ frequency: 'MONTHLY', anchor_date: '2027-01-29' })).toBe(false);
    expect(repeatDayOk({ frequency: 'ONCE', anchor_date: '2027-01-31' })).toBe(true);
  });
});

describe('planner — Google Calendar RRULE', () => {
  it('matches the due-date maths for each frequency', () => {
    expect(rruleFor({ frequency: 'ONCE', anchor_date: '2027-01-05', end_date: null })).toBeNull();
    expect(rruleFor({ frequency: 'MONTHLY', anchor_date: '2027-01-05', end_date: null })).toBe('RRULE:FREQ=MONTHLY;BYMONTHDAY=5');
    expect(rruleFor({ frequency: 'QUARTERLY', anchor_date: '2027-03-28', end_date: null })).toBe('RRULE:FREQ=MONTHLY;INTERVAL=3;BYMONTHDAY=28');
    expect(rruleFor({ frequency: 'YEARLY', anchor_date: '2027-04-15', end_date: '2030-04-15' })).toBe('RRULE:FREQ=YEARLY;UNTIL=20300415');
  });
});

describe('planner — weeks, quarters, states', () => {
  it('mondayOf: Monday of the ISO week, Sunday belongs to the week before', () => {
    expect(mondayOf('2026-12-10')).toBe('2026-12-07'); // Thursday
    expect(mondayOf('2026-12-07')).toBe('2026-12-07'); // Monday
    expect(mondayOf('2026-12-13')).toBe('2026-12-07'); // Sunday
    expect(mondayOf('2027-01-01')).toBe('2026-12-28'); // across a year end
  });
  it('quarterOf', () => {
    expect([quarterOf('2027-01-01'), quarterOf('2027-03-31'), quarterOf('2027-04-01'), quarterOf('2027-12-31')]).toEqual([1, 1, 2, 4]);
  });
  it('dueState', () => {
    expect(dueState('2027-01-04', '2027-01-05', null)).toBe('OVERDUE');
    expect(dueState('2027-01-05', '2027-01-05', null)).toBe('DUE_TODAY');
    expect(dueState('2027-01-06', '2027-01-05', null)).toBe('UPCOMING');
    expect(dueState('2027-01-04', '2027-01-05', 'DONE')).toBe('DONE');
    expect(dueState('2027-01-04', '2027-01-05', 'SKIPPED')).toBe('SKIPPED');
  });
  it('isISODate rejects impossible dates', () => {
    expect(isISODate('2027-02-28')).toBe(true);
    expect(isISODate('2027-02-29')).toBe(false);
    expect(isISODate('2027-2-1')).toBe(false);
  });
  it('addDays, nextMonthlyDay, ttToday', () => {
    expect(addDays('2026-12-30', 3)).toBe('2027-01-02');
    expect(nextMonthlyDay('2026-12-05', 5)).toBe('2026-12-05');
    expect(nextMonthlyDay('2026-12-06', 5)).toBe('2027-01-05');
    // 02:00 UTC on 11 Dec is still 10 Dec in Trinidad (UTC-4)
    expect(ttToday(new Date('2026-12-11T02:00:00Z'))).toBe('2026-12-10');
  });
  it('statementTitle does not repeat the bank name and shows the last four', () => {
    expect(statementTitle({ institution_name: 'RBC', account_name: 'eSavings', account_number_last4: '3841' })).toBe('Statement: RBC eSavings ••3841');
    expect(statementTitle({ institution_name: 'FCB', account_name: 'FCB Super Cheq', account_number_last4: null })).toBe('Statement: FCB Super Cheq');
  });
});

// ── Part 2: database ─────────────────────────────────────────────────────────

const DB_URL = process.env.DATABASE_URL_FAMILY;
const describe_ = DB_URL ? describe : describe.skip;

const OWNER_A = 'c6000000-0000-0000-0001-000000000001';
const OWNER_B = 'c6000000-0000-0000-0001-000000000002';
const ctxA: RLSContext = { userId: OWNER_A, tenantId: '', isOwner: true, ownerId: OWNER_A };
const ctxB: RLSContext = { userId: OWNER_B, tenantId: '', isOwner: true, ownerId: OWNER_B };
const GOAL = 'c6000000-0000-0000-0002-000000000001';
const OBL = 'c6000000-0000-0000-0003-000000000001';
const ACCT = 'c6000000-0000-0000-0004-000000000001';
const ROBERT = '00000000-0000-0000-0001-000000000008';

describe_('planner — jag_family RLS and constraints (042)', () => {
  let pool: Pool;
  const asOwner = async <R>(ctx: RLSContext, fn: (c: PoolClient) => Promise<R>): Promise<R> => {
    const c = await pool.connect();
    try { return await withOwnerRLS(c, ctx, fn); } finally { c.release(); }
  };
  const cleanup = async () => {
    for (const ctx of [ctxA, ctxB]) {
      await asOwner(ctx, async c => {
        await c.query(`DELETE FROM plan_week_focus WHERE owner_id = $1`, [ctx.ownerId]);
        await c.query(`DELETE FROM plan_weeks WHERE owner_id = $1`, [ctx.ownerId]);
        await c.query(`DELETE FROM plan_obligations WHERE owner_id = $1`, [ctx.ownerId]);
        await c.query(`DELETE FROM plan_goals WHERE owner_id = $1`, [ctx.ownerId]);
        await c.query(`DELETE FROM fin_accounts WHERE owner_id = $1`, [ctx.ownerId]);
      });
    }
  };

  beforeAll(async () => {
    pool = new Pool({ connectionString: DB_URL });
    await cleanup();
    await asOwner(ctxA, async c => {
      await c.query(
        `INSERT INTO plan_goals (id, owner_id, year, life_area, party_id, title) VALUES ($1, $2, 2027, 'FINANCE', $3, 'Clear the card')`,
        [GOAL, OWNER_A, ROBERT]);
      await c.query(
        `INSERT INTO plan_goal_targets (owner_id, goal_id, quarter, title, target_value, current_value, unit)
         VALUES ($1, $2, 1, 'Pay down', 10000, 2500, 'TTD')`, [OWNER_A, GOAL]);
      await c.query(
        `INSERT INTO plan_obligations (id, owner_id, title, category, frequency, anchor_date)
         VALUES ($1, $2, 'Landlord Business Surcharge', 'TAX_FILING', 'QUARTERLY', '2027-03-28')`, [OBL, OWNER_A]);
      await c.query(
        `INSERT INTO plan_obligation_checks (owner_id, obligation_id, due_date, status) VALUES ($1, $2, '2027-03-28', 'DONE')`,
        [OWNER_A, OBL]);
      await c.query(`INSERT INTO plan_weeks (owner_id, week_start, notes) VALUES ($1, '2027-01-04', 'first week')`, [OWNER_A]);
      await c.query(`INSERT INTO plan_week_focus (owner_id, week_start, position, title) VALUES ($1, '2027-01-04', 1, 'Write goals')`, [OWNER_A]);
    });
  });

  afterAll(async () => {
    await cleanup();
    await pool.end();
  });

  it('owner A sees their rows in all six tables', async () => {
    const counts = await asOwner(ctxA, async c => {
      const out: Record<string, number> = {};
      for (const t of ['plan_goals', 'plan_goal_targets', 'plan_obligations', 'plan_obligation_checks', 'plan_weeks', 'plan_week_focus']) {
        out[t] = (await c.query(`SELECT count(*)::int AS n FROM ${t}`)).rows[0].n;
      }
      return out;
    });
    expect(Object.values(counts).every(n => n >= 1)).toBe(true);
  });

  it('owner B sees none of owner A\'s rows', async () => {
    const counts = await asOwner(ctxB, async c => {
      const out: number[] = [];
      for (const t of ['plan_goals', 'plan_goal_targets', 'plan_obligations', 'plan_obligation_checks', 'plan_weeks', 'plan_week_focus']) {
        out.push((await c.query(`SELECT count(*)::int AS n FROM ${t} WHERE owner_id = $1`, [OWNER_A])).rows[0].n);
      }
      return out;
    });
    expect(counts).toEqual([0, 0, 0, 0, 0, 0]);
  });

  it('owner B cannot update or delete owner A\'s goal (0 rows)', async () => {
    const r = await asOwner(ctxB, async c => {
      const u = await c.query(`UPDATE plan_goals SET title = 'hacked' WHERE id = $1`, [GOAL]);
      const d = await c.query(`DELETE FROM plan_obligations WHERE id = $1`, [OBL]);
      return [u.rowCount, d.rowCount];
    });
    expect(r).toEqual([0, 0]);
  });

  it('owner B cannot write a row stamped with owner A\'s id', async () => {
    await expect(asOwner(ctxB, c => c.query(
      `INSERT INTO plan_goals (owner_id, year, life_area, title) VALUES ($1, 2027, 'HEALTH', 'x')`, [OWNER_A],
    ))).rejects.toThrow(/row-level security/);
  });

  it('no session owner at all: nothing visible', async () => {
    const c = await pool.connect();
    try {
      const n = (await c.query(`SELECT count(*)::int AS n FROM plan_goals WHERE owner_id = $1`, [OWNER_A])).rows[0].n;
      expect(n).toBe(0);
    } finally { c.release(); }
  });

  it('one check per due date', async () => {
    await expect(asOwner(ctxA, c => c.query(
      `INSERT INTO plan_obligation_checks (owner_id, obligation_id, due_date, status) VALUES ($1, $2, '2027-03-28', 'SKIPPED')`,
      [OWNER_A, OBL],
    ))).rejects.toThrow(/plan_obligation_checks_uniq/);
  });

  it('a repeating obligation on the 29th–31st is refused', async () => {
    await expect(asOwner(ctxA, c => c.query(
      `INSERT INTO plan_obligations (owner_id, title, category, frequency, anchor_date) VALUES ($1, 'x', 'BILL', 'MONTHLY', '2027-01-30')`,
      [OWNER_A],
    ))).rejects.toThrow(/plan_obligations_repeat_day/);
  });

  it('a week must start on a Monday', async () => {
    await expect(asOwner(ctxA, c => c.query(
      `INSERT INTO plan_weeks (owner_id, week_start) VALUES ($1, '2027-01-05')`, [OWNER_A],
    ))).rejects.toThrow(/check constraint/);
  });

  it('one generated obligation per Finance account', async () => {
    await asOwner(ctxA, async c => {
      await c.query(
        `INSERT INTO fin_accounts (id, owner_id, owner_entity_id, account_name, institution_name, account_type)
         VALUES ($1, $2, $3, 'eSavings', 'RBC', 'SAVINGS')`, [ACCT, OWNER_A, ROBERT]);
      await c.query(
        `INSERT INTO plan_obligations (owner_id, title, category, frequency, anchor_date, source_type, source_id)
         VALUES ($1, 'Statement: RBC eSavings', 'STATEMENT', 'MONTHLY', '2027-01-05', 'FIN_ACCOUNT', $2)`, [OWNER_A, ACCT]);
    });
    await expect(asOwner(ctxA, c => c.query(
      `INSERT INTO plan_obligations (owner_id, title, category, frequency, anchor_date, source_type, source_id)
       VALUES ($1, 'dup', 'STATEMENT', 'MONTHLY', '2027-01-05', 'FIN_ACCOUNT', $2)`, [OWNER_A, ACCT],
    ))).rejects.toThrow(/uq_plan_obligations_source/);
  });

  it('deleting a goal removes its targets; deleting an obligation removes its checks', async () => {
    const left = await asOwner(ctxA, async c => {
      await c.query(`DELETE FROM plan_goals WHERE id = $1`, [GOAL]);
      await c.query(`DELETE FROM plan_obligations WHERE id = $1`, [OBL]);
      const t = (await c.query(`SELECT count(*)::int AS n FROM plan_goal_targets WHERE goal_id = $1`, [GOAL])).rows[0].n;
      const k = (await c.query(`SELECT count(*)::int AS n FROM plan_obligation_checks WHERE obligation_id = $1`, [OBL])).rows[0].n;
      return [t, k];
    });
    expect(left).toEqual([0, 0]);
  });
});
