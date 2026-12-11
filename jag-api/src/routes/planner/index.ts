// Planner v1 — goals, recurring obligations, weekly review (jag_family 042)
//
// Goals
//   GET    /api/v1/planner/goals?year=2027                 goals of a year, each with its quarterly targets
//   POST   /api/v1/planner/goals                           { year, life_area, title, party_id?, why? }
//   PATCH  /api/v1/planner/goals/:id                       title / why / life_area / party_id / status / sort_order
//   DELETE /api/v1/planner/goals/:id                       (its targets go with it)
//   POST   /api/v1/planner/goals/:id/targets               { quarter, title, target_value?, current_value?, unit? }
//   PATCH  /api/v1/planner/targets/:id                     any of those + is_done
//   DELETE /api/v1/planner/targets/:id
// Obligations (recurring deadlines no other module holds)
//   GET    /api/v1/planner/obligations                     every rule, with its next due date and calendar status
//   POST   /api/v1/planner/obligations                     { title, category, frequency, anchor_date, party_id?, end_date?, notes? }
//   PATCH  /api/v1/planner/obligations/:id                 any of those + is_active
//   DELETE /api/v1/planner/obligations/:id                 (removes its Google event too)
//   POST   /api/v1/planner/obligations/statement-checklist { day?: 1–28 (default 5) } — one monthly line per active Finance account
//   POST   /api/v1/planner/obligations/sync-all            push every rule to the "JAG Planner" Google calendar
//   GET    /api/v1/planner/due?from=&to=                   each due date in the window, with DONE/SKIPPED/OVERDUE/DUE_TODAY/UPCOMING
//   PUT    /api/v1/planner/obligations/:id/checks/:date    { status: DONE|SKIPPED, note? } — tick one due date off
//   DELETE /api/v1/planner/obligations/:id/checks/:date    untick it
// Weekly review
//   GET    /api/v1/planner/week?week_start=                the week (default: this one): notes, top three, due dates
//                                                          (overdue + next 14 days), this quarter's targets, Google events
//   PUT    /api/v1/planner/week/:week_start                { notes?, reviewed?: boolean }
//   PUT    /api/v1/planner/week/:week_start/focus/:pos     { title, is_done? } — one of the week's top three (pos 1–3)
//   DELETE /api/v1/planner/week/:week_start/focus/:pos
//   GET    /api/v1/planner/calendar/status                 which Google calendars are set up
//
// Owner only. All dates are YYYY-MM-DD calendar days in Trinidad. See lib/planner.ts for the
// date maths and lib/planner-calendar.ts for Google. Not HR performance goals, not the
// Lifestyle coach, not other modules' expiry dates (those join in the obligations calendar later).

import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import type { PoolClient } from 'pg';
import { requireAuth } from '../../middleware/auth';
import { requireOwner } from '../../middleware/owner';
import { withOwnerRLS, type RLSContext } from '../../middleware/rls';
import { familyPool } from '../../db/index';
import { logger } from '../../lib/logger';
import { ok, err } from '../../lib/response';
import {
  addDays, dueDatesBetween, dueState, isISODate, mondayOf, nextMonthlyDay, quarterOf, repeatDayOk,
  statementTitle, ttToday, STATEMENT_ACCOUNT_TYPES, type Frequency,
} from '../../lib/planner';
import {
  deleteObligationEvent, listMainCalendarEvents, mainCalendarId, plannerCalendarId, upsertObligationEvent,
  type ObligationForCalendar,
} from '../../lib/planner-calendar';

export const plannerRouter = Router();
plannerRouter.use(requireAuth());
plannerRouter.use(requireOwner());

// ── Schemas ───────────────────────────────────────────────────────────────────

const LIFE_AREAS = ['BUSINESS', 'FINANCE', 'HEALTH', 'FAMILY', 'GROWTH', 'HOBBIES', 'HOME_ADMIN'] as const;
const CATEGORIES = ['STATEMENT', 'TAX_FILING', 'BILL', 'RENEWAL', 'OTHER'] as const;
const FREQUENCIES = ['ONCE', 'MONTHLY', 'QUARTERLY', 'YEARLY'] as const;

const isoDate = z.string().refine(isISODate, 'Must be a real date YYYY-MM-DD');
const UUIDParam = z.object({ id: z.string().uuid() });
const money = z.number().min(0).max(999_999_999_999);

const GoalsQuery = z.object({ year: z.coerce.number().int().min(2020).max(2100).optional() }).strict();
const GoalCreate = z.object({
  year:      z.number().int().min(2020).max(2100),
  life_area: z.enum(LIFE_AREAS),
  title:     z.string().trim().min(1).max(200),
  party_id:  z.string().uuid().nullable().optional(),
  why:       z.string().max(1000).nullable().optional(),
}).strict();
const GoalPatch = z.object({
  life_area:  z.enum(LIFE_AREAS).optional(),
  title:      z.string().trim().min(1).max(200).optional(),
  party_id:   z.string().uuid().nullable().optional(),
  why:        z.string().max(1000).nullable().optional(),
  status:     z.enum(['ACTIVE', 'DONE', 'DROPPED']).optional(),
  sort_order: z.number().int().min(0).max(100_000).optional(),
}).strict();
const TargetCreate = z.object({
  quarter:       z.number().int().min(1).max(4),
  title:         z.string().trim().min(1).max(300),
  target_value:  money.positive().nullable().optional(),
  current_value: money.nullable().optional(),
  unit:          z.string().trim().max(30).nullable().optional(),
}).strict();
const TargetPatch = TargetCreate.partial().extend({
  is_done:    z.boolean().optional(),
  sort_order: z.number().int().min(0).max(100_000).optional(),
}).strict();

const ObligationCreate = z.object({
  title:       z.string().trim().min(1).max(200),
  category:    z.enum(CATEGORIES),
  frequency:   z.enum(FREQUENCIES),
  anchor_date: isoDate,
  end_date:    isoDate.nullable().optional(),
  party_id:    z.string().uuid().nullable().optional(),
  notes:       z.string().max(1000).nullable().optional(),
}).strict();
const ObligationPatch = ObligationCreate.partial().extend({ is_active: z.boolean().optional() }).strict();
const ChecklistBody = z.object({ day: z.number().int().min(1).max(28).default(5) }).strict();
const DueQuery = z.object({ from: isoDate.optional(), to: isoDate.optional() }).strict();
const CheckParams = z.object({ id: z.string().uuid(), date: isoDate });
const CheckBody = z.object({ status: z.enum(['DONE', 'SKIPPED']), note: z.string().max(500).nullable().optional() }).strict();

const mondayDate = isoDate.refine(s => mondayOf(s) === s, 'week_start must be a Monday');
const WeekQuery = z.object({ week_start: mondayDate.optional() }).strict();
const WeekParams = z.object({ week_start: mondayDate });
const WeekBody = z.object({ notes: z.string().max(4000).nullable().optional(), reviewed: z.boolean().optional() }).strict();
const FocusParams = z.object({ week_start: mondayDate, pos: z.coerce.number().int().min(1).max(3) });
const FocusBody = z.object({ title: z.string().trim().min(1).max(200), is_done: z.boolean().optional() }).strict();

// ── Helpers ───────────────────────────────────────────────────────────────────

const NOT_FOUND = Symbol('not_found');

function bad(res: Response, issues: z.ZodIssue[]): void {
  res.status(422).json(err(issues.map(i => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '), 'VALIDATION_ERROR'));
}

function run<T>(ctx: RLSContext, fn: (c: PoolClient) => Promise<T>): Promise<T> {
  return familyPool.connect().then(async c => {
    try { return await withOwnerRLS(c, ctx, fn); } finally { c.release(); }
  });
}

const OBLIGATION_COLS = `id, title, category, party_id, frequency, anchor_date::text AS anchor_date,
  end_date::text AS end_date, notes, source_type, source_id, is_active, gcal_event_id, gcal_synced_at, gcal_error,
  created_at, last_modified_at`;

interface ObligationRow extends ObligationForCalendar {
  id: string;
  party_id: string | null;
  frequency: Frequency;
  is_active: boolean;
  source_type: string | null;
  source_id: string | null;
  gcal_synced_at: string | null;
  gcal_error: string | null;
}

/** Mirror one obligation to Google and record the outcome on the row. Never throws. */
async function syncObligation(ctx: RLSContext, ob: ObligationRow): Promise<void> {
  const result = ob.is_active ? await upsertObligationEvent(ob)
    : ob.gcal_event_id ? await deleteObligationEvent(ob.gcal_event_id) : { configured: false as const };
  if (!result.configured) return;
  try {
    await run(ctx, c => c.query(
      `UPDATE plan_obligations SET gcal_event_id = $2, gcal_synced_at = CASE WHEN $3 THEN now() ELSE gcal_synced_at END,
              gcal_error = $4 WHERE id = $1`,
      [ob.id, result.ok ? (ob.is_active ? result.eventId : null) : ob.gcal_event_id, result.ok, result.ok ? null : result.error]));
  } catch (e) {
    logger.warn({ entity: 'PLANNER', action: 'GCAL_STATUS_SAVE_FAILED', obligation_id: ob.id, error: (e as Error).message });
  }
  if (!result.ok) logger.warn({ entity: 'PLANNER', action: 'GCAL_SYNC_FAILED', obligation_id: ob.id, error: result.error });
}

interface DueItem {
  obligation_id: string; title: string; category: string; party_id: string | null; frequency: Frequency;
  due_date: string; state: string; note: string | null;
}

async function dueBetween(c: PoolClient, from: string, to: string, today: string): Promise<DueItem[]> {
  const obs = (await c.query<ObligationRow>(
    `SELECT ${OBLIGATION_COLS} FROM plan_obligations WHERE is_active AND anchor_date <= $1 ORDER BY title`, [to])).rows;
  if (obs.length === 0) return [];
  const checks = (await c.query<{ obligation_id: string; due_date: string; status: 'DONE' | 'SKIPPED'; note: string | null }>(
    `SELECT obligation_id, due_date::text AS due_date, status, note FROM plan_obligation_checks
      WHERE due_date BETWEEN $1 AND $2`, [from, to])).rows;
  const byKey = new Map(checks.map(k => [`${k.obligation_id}|${k.due_date}`, k]));
  const out: DueItem[] = [];
  for (const ob of obs) {
    for (const d of dueDatesBetween(ob, from, to)) {
      const k = byKey.get(`${ob.id}|${d}`);
      out.push({
        obligation_id: ob.id, title: ob.title, category: ob.category, party_id: ob.party_id, frequency: ob.frequency,
        due_date: d, state: dueState(d, today, k?.status ?? null), note: k?.note ?? null,
      });
    }
  }
  return out.sort((a, b) => a.due_date.localeCompare(b.due_date) || a.title.localeCompare(b.title));
}

// ── Goals ─────────────────────────────────────────────────────────────────────

plannerRouter.get('/goals', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const q = GoalsQuery.safeParse(req.query);
    if (!q.success) { bad(res, q.error.issues); return; }
    const year = q.data.year ?? Number(ttToday().slice(0, 4));
    const data = await run(req.rlsCtx, async c => {
      const goals = (await c.query(
        `SELECT id, year, life_area, party_id, title, why, status, sort_order, created_at, last_modified_at
           FROM plan_goals WHERE year = $1 ORDER BY life_area, sort_order, created_at`, [year])).rows;
      const targets = (await c.query(
        `SELECT t.id, t.goal_id, t.quarter, t.title, t.target_value, t.current_value, t.unit, t.is_done, t.done_at, t.sort_order
           FROM plan_goal_targets t JOIN plan_goals g ON g.id = t.goal_id
          WHERE g.year = $1 ORDER BY t.quarter, t.sort_order, t.created_at`, [year])).rows;
      return { year, goals: goals.map(g => ({ ...g, targets: targets.filter(t => t.goal_id === g.id) })) };
    });
    res.json(ok(data));
  } catch (e) { next(e); }
});

plannerRouter.post('/goals', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const b = GoalCreate.safeParse(req.body);
    if (!b.success) { bad(res, b.error.issues); return; }
    const { ownerId, userId } = req.rlsCtx;
    const row = await run(req.rlsCtx, async c => (await c.query(
      `INSERT INTO plan_goals (owner_id, year, life_area, party_id, title, why, last_modified_by, sort_order)
       VALUES ($1, $2::smallint, $3::varchar, $4, $5, $6, $7,
               COALESCE((SELECT max(sort_order) + 1 FROM plan_goals WHERE year = $2::smallint AND life_area = $3::varchar), 0))
       RETURNING *`,
      [ownerId, b.data.year, b.data.life_area, b.data.party_id ?? null, b.data.title, b.data.why ?? null, userId])).rows[0]);
    logger.info({ entity: 'PLANNER', action: 'GOAL_CREATED', user_id: userId, goal_id: row.id });
    res.status(201).json(ok({ ...row, targets: [] }));
  } catch (e) { next(e); }
});

/** Build "SET a = $2, b = $3" from the keys present in a parsed PATCH body. */
function setClause(body: Record<string, unknown>, allowed: readonly string[], firstParam = 2): { sql: string; values: unknown[] } {
  const keys = allowed.filter(k => body[k] !== undefined);
  return {
    sql: keys.map((k, i) => `${k} = $${i + firstParam}`).join(', '),
    values: keys.map(k => body[k]),
  };
}

plannerRouter.patch('/goals/:id', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const p = UUIDParam.safeParse(req.params);
    const b = GoalPatch.safeParse(req.body);
    if (!p.success) { bad(res, p.error.issues); return; }
    if (!b.success) { bad(res, b.error.issues); return; }
    const { sql, values } = setClause(b.data, ['life_area', 'title', 'party_id', 'why', 'status', 'sort_order']);
    if (!sql) { res.status(422).json(err('Nothing to change.', 'VALIDATION_ERROR')); return; }
    const row = await run(req.rlsCtx, async c => (await c.query(
      `UPDATE plan_goals SET ${sql}, last_modified_at = now(), last_modified_by = $${values.length + 2}
        WHERE id = $1 RETURNING *`, [p.data.id, ...values, req.rlsCtx.userId])).rows[0] ?? NOT_FOUND);
    if (row === NOT_FOUND) { res.status(404).json(err('Goal not found.', 'NOT_FOUND')); return; }
    res.json(ok(row));
  } catch (e) { next(e); }
});

plannerRouter.delete('/goals/:id', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const p = UUIDParam.safeParse(req.params);
    if (!p.success) { bad(res, p.error.issues); return; }
    const n = await run(req.rlsCtx, async c => (await c.query(`DELETE FROM plan_goals WHERE id = $1`, [p.data.id])).rowCount);
    if (!n) { res.status(404).json(err('Goal not found.', 'NOT_FOUND')); return; }
    res.json(ok({ deleted: true }));
  } catch (e) { next(e); }
});

plannerRouter.post('/goals/:id/targets', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const p = UUIDParam.safeParse(req.params);
    const b = TargetCreate.safeParse(req.body);
    if (!p.success) { bad(res, p.error.issues); return; }
    if (!b.success) { bad(res, b.error.issues); return; }
    const { ownerId, userId } = req.rlsCtx;
    const row = await run(req.rlsCtx, async c => {
      const goal = await c.query(`SELECT id FROM plan_goals WHERE id = $1`, [p.data.id]);
      if (goal.rowCount === 0) return NOT_FOUND;
      return (await c.query(
        `INSERT INTO plan_goal_targets (owner_id, goal_id, quarter, title, target_value, current_value, unit, last_modified_by, sort_order)
         VALUES ($1, $2::uuid, $3::smallint, $4, $5, $6, $7, $8,
                 COALESCE((SELECT max(sort_order) + 1 FROM plan_goal_targets WHERE goal_id = $2::uuid AND quarter = $3::smallint), 0))
         RETURNING *`,
        [ownerId, p.data.id, b.data.quarter, b.data.title, b.data.target_value ?? null, b.data.current_value ?? null,
         b.data.unit ?? null, userId])).rows[0];
    });
    if (row === NOT_FOUND) { res.status(404).json(err('Goal not found.', 'NOT_FOUND')); return; }
    res.status(201).json(ok(row));
  } catch (e) { next(e); }
});

plannerRouter.patch('/targets/:id', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const p = UUIDParam.safeParse(req.params);
    const b = TargetPatch.safeParse(req.body);
    if (!p.success) { bad(res, p.error.issues); return; }
    if (!b.success) { bad(res, b.error.issues); return; }
    const body: Record<string, unknown> = { ...b.data };
    const { sql, values } = setClause(body, ['quarter', 'title', 'target_value', 'current_value', 'unit', 'is_done', 'sort_order']);
    if (!sql) { res.status(422).json(err('Nothing to change.', 'VALIDATION_ERROR')); return; }
    // done_at follows is_done (DB CHECK keeps them in step). Written from the request value:
    // inside SET, `is_done` would still read the row's OLD value.
    const doneSql = b.data.is_done === undefined ? ''
      : b.data.is_done ? ', done_at = COALESCE(done_at, now())' : ', done_at = NULL';
    const row = await run(req.rlsCtx, async c => (await c.query(
      `UPDATE plan_goal_targets SET ${sql}${doneSql}, last_modified_at = now(), last_modified_by = $${values.length + 2}
        WHERE id = $1 RETURNING *`, [p.data.id, ...values, req.rlsCtx.userId])).rows[0] ?? NOT_FOUND);
    if (row === NOT_FOUND) { res.status(404).json(err('Target not found.', 'NOT_FOUND')); return; }
    res.json(ok(row));
  } catch (e) { next(e); }
});

plannerRouter.delete('/targets/:id', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const p = UUIDParam.safeParse(req.params);
    if (!p.success) { bad(res, p.error.issues); return; }
    const n = await run(req.rlsCtx, async c => (await c.query(`DELETE FROM plan_goal_targets WHERE id = $1`, [p.data.id])).rowCount);
    if (!n) { res.status(404).json(err('Target not found.', 'NOT_FOUND')); return; }
    res.json(ok({ deleted: true }));
  } catch (e) { next(e); }
});

// ── Obligations ───────────────────────────────────────────────────────────────

plannerRouter.get('/obligations', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const today = ttToday();
    const rows = await run(req.rlsCtx, async c => (await c.query<ObligationRow>(
      `SELECT ${OBLIGATION_COLS} FROM plan_obligations ORDER BY is_active DESC, category, title`)).rows);
    const horizon = addDays(today, 3 * 366);
    const data = rows.map(o => ({ ...o, next_due: dueDatesBetween(o, today, horizon)[0] ?? null }));
    res.json(ok({ obligations: data, calendar_configured: !!plannerCalendarId() }));
  } catch (e) { next(e); }
});

function ruleProblem(r: { frequency: Frequency; anchor_date: string; end_date?: string | null }): string | null {
  if (!repeatDayOk(r)) return 'A repeating obligation must fall on day 1–28 of the month (every month has those days).';
  if (r.end_date && r.end_date < r.anchor_date) return 'end_date must be on or after the first due date.';
  return null;
}

plannerRouter.post('/obligations', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const b = ObligationCreate.safeParse(req.body);
    if (!b.success) { bad(res, b.error.issues); return; }
    const problem = ruleProblem(b.data);
    if (problem) { res.status(422).json(err(problem, 'VALIDATION_ERROR')); return; }
    const { ownerId, userId } = req.rlsCtx;
    const row = await run(req.rlsCtx, async c => (await c.query<ObligationRow>(
      `INSERT INTO plan_obligations (owner_id, title, category, party_id, frequency, anchor_date, end_date, notes, last_modified_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING ${OBLIGATION_COLS}`,
      [ownerId, b.data.title, b.data.category, b.data.party_id ?? null, b.data.frequency, b.data.anchor_date,
       b.data.end_date ?? null, b.data.notes ?? null, userId])).rows[0]);
    await syncObligation(req.rlsCtx, row);
    const fresh = await run(req.rlsCtx, async c => (await c.query(`SELECT ${OBLIGATION_COLS} FROM plan_obligations WHERE id = $1`, [row.id])).rows[0]);
    logger.info({ entity: 'PLANNER', action: 'OBLIGATION_CREATED', user_id: userId, obligation_id: row.id });
    res.status(201).json(ok(fresh));
  } catch (e) { next(e); }
});

plannerRouter.patch('/obligations/:id', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const p = UUIDParam.safeParse(req.params);
    const b = ObligationPatch.safeParse(req.body);
    if (!p.success) { bad(res, p.error.issues); return; }
    if (!b.success) { bad(res, b.error.issues); return; }
    const { sql, values } = setClause(b.data, ['title', 'category', 'party_id', 'frequency', 'anchor_date', 'end_date', 'notes', 'is_active']);
    if (!sql) { res.status(422).json(err('Nothing to change.', 'VALIDATION_ERROR')); return; }
    const row = await run(req.rlsCtx, async c => {
      const cur = (await c.query<ObligationRow>(`SELECT ${OBLIGATION_COLS} FROM plan_obligations WHERE id = $1`, [p.data.id])).rows[0];
      if (!cur) return NOT_FOUND;
      const problem = ruleProblem({
        frequency: b.data.frequency ?? cur.frequency,
        anchor_date: b.data.anchor_date ?? cur.anchor_date,
        end_date: b.data.end_date === undefined ? cur.end_date : b.data.end_date,
      });
      if (problem) return problem;
      return (await c.query<ObligationRow>(
        `UPDATE plan_obligations SET ${sql}, last_modified_at = now(), last_modified_by = $${values.length + 2}
          WHERE id = $1 RETURNING ${OBLIGATION_COLS}`, [p.data.id, ...values, req.rlsCtx.userId])).rows[0];
    });
    if (row === NOT_FOUND) { res.status(404).json(err('Obligation not found.', 'NOT_FOUND')); return; }
    if (typeof row === 'string') { res.status(422).json(err(row, 'VALIDATION_ERROR')); return; }
    await syncObligation(req.rlsCtx, row);
    const fresh = await run(req.rlsCtx, async c => (await c.query(`SELECT ${OBLIGATION_COLS} FROM plan_obligations WHERE id = $1`, [row.id])).rows[0]);
    res.json(ok(fresh));
  } catch (e) { next(e); }
});

plannerRouter.delete('/obligations/:id', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const p = UUIDParam.safeParse(req.params);
    if (!p.success) { bad(res, p.error.issues); return; }
    const gone = await run(req.rlsCtx, async c => ((await c.query<{ gcal_event_id: string | null }>(
      `DELETE FROM plan_obligations WHERE id = $1 RETURNING gcal_event_id`, [p.data.id])).rows[0] as
      { gcal_event_id: string | null } | undefined) ?? NOT_FOUND);
    if (gone === NOT_FOUND) { res.status(404).json(err('Obligation not found.', 'NOT_FOUND')); return; }
    if (gone.gcal_event_id) {
      const r = await deleteObligationEvent(gone.gcal_event_id);
      if (r.configured && !r.ok) logger.warn({ entity: 'PLANNER', action: 'GCAL_DELETE_FAILED', event_id: gone.gcal_event_id, error: r.error });
    }
    res.json(ok({ deleted: true }));
  } catch (e) { next(e); }
});

plannerRouter.post('/obligations/statement-checklist', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const b = ChecklistBody.safeParse(req.body ?? {});
    if (!b.success) { bad(res, b.error.issues); return; }
    const { ownerId, userId } = req.rlsCtx;
    const anchor = nextMonthlyDay(ttToday(), b.data.day);
    // Reads fin_accounts (same database, read-only) so the accounts are not typed in twice
    // (Golden Rule 1). Only adds lines for accounts that don't have one yet.
    const created = await run(req.rlsCtx, async c => {
      const accts = (await c.query<{ id: string; owner_entity_id: string; institution_name: string; account_name: string; account_number_last4: string | null }>(
        `SELECT a.id, a.owner_entity_id, a.institution_name, a.account_name, a.account_number_last4
           FROM fin_accounts a
          WHERE a.is_active AND a.account_type = ANY($1)
            AND NOT EXISTS (SELECT 1 FROM plan_obligations o WHERE o.source_type = 'FIN_ACCOUNT' AND o.source_id = a.id)
          ORDER BY a.institution_name, a.account_name`, [STATEMENT_ACCOUNT_TYPES as unknown as string[]])).rows;
      const out: ObligationRow[] = [];
      for (const a of accts) {
        out.push((await c.query<ObligationRow>(
          `INSERT INTO plan_obligations (owner_id, title, category, party_id, frequency, anchor_date, source_type, source_id, last_modified_by)
           VALUES ($1, $2, 'STATEMENT', $3, 'MONTHLY', $4, 'FIN_ACCOUNT', $5, $6) RETURNING ${OBLIGATION_COLS}`,
          [ownerId, statementTitle(a), a.owner_entity_id, anchor, a.id, userId])).rows[0]);
      }
      return out;
    });
    for (const ob of created) await syncObligation(req.rlsCtx, ob);
    logger.info({ entity: 'PLANNER', action: 'STATEMENT_CHECKLIST', user_id: userId, created: created.length });
    res.json(ok({ created: created.length, first_due: anchor }));
  } catch (e) { next(e); }
});

plannerRouter.post('/obligations/sync-all', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    if (!plannerCalendarId()) { res.status(409).json(err('The JAG Planner Google calendar is not set up yet (GOOGLE_PLANNER_CALENDAR_ID).', 'CALENDAR_NOT_CONFIGURED')); return; }
    const rows = await run(req.rlsCtx, async c => (await c.query<ObligationRow>(
      `SELECT ${OBLIGATION_COLS} FROM plan_obligations WHERE is_active OR gcal_event_id IS NOT NULL`)).rows);
    for (const ob of rows) await syncObligation(req.rlsCtx, ob);
    const failed = await run(req.rlsCtx, async c => (await c.query(
      `SELECT count(*)::int AS n FROM plan_obligations WHERE gcal_error IS NOT NULL`)).rows[0].n as number);
    res.json(ok({ synced: rows.length - failed, failed }));
  } catch (e) { next(e); }
});

plannerRouter.get('/due', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const q = DueQuery.safeParse(req.query);
    if (!q.success) { bad(res, q.error.issues); return; }
    const today = ttToday();
    const from = q.data.from ?? addDays(today, -60);
    const to = q.data.to ?? addDays(today, 14);
    if (to < from || to > addDays(from, 400)) { res.status(422).json(err('Window must run forwards and span at most 400 days.', 'VALIDATION_ERROR')); return; }
    const items = await run(req.rlsCtx, c => dueBetween(c, from, to, today));
    res.json(ok({ from, to, today, items }));
  } catch (e) { next(e); }
});

plannerRouter.put('/obligations/:id/checks/:date', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const p = CheckParams.safeParse(req.params);
    const b = CheckBody.safeParse(req.body);
    if (!p.success) { bad(res, p.error.issues); return; }
    if (!b.success) { bad(res, b.error.issues); return; }
    const { ownerId, userId } = req.rlsCtx;
    const out = await run(req.rlsCtx, async c => {
      const ob = (await c.query<ObligationRow>(`SELECT ${OBLIGATION_COLS} FROM plan_obligations WHERE id = $1`, [p.data.id])).rows[0];
      if (!ob) return NOT_FOUND;
      if (dueDatesBetween(ob, p.data.date, p.data.date).length === 0) return 'NOT_A_DUE_DATE';
      return (await c.query(
        `INSERT INTO plan_obligation_checks (owner_id, obligation_id, due_date, status, note, checked_by)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (obligation_id, due_date)
         DO UPDATE SET status = EXCLUDED.status, note = EXCLUDED.note, checked_at = now(), checked_by = EXCLUDED.checked_by
         RETURNING obligation_id, due_date::text AS due_date, status, note, checked_at`,
        [ownerId, p.data.id, p.data.date, b.data.status, b.data.note ?? null, userId])).rows[0];
    });
    if (out === NOT_FOUND) { res.status(404).json(err('Obligation not found.', 'NOT_FOUND')); return; }
    if (out === 'NOT_A_DUE_DATE') { res.status(422).json(err('That date is not one of this obligation\'s due dates.', 'NOT_A_DUE_DATE')); return; }
    res.json(ok(out));
  } catch (e) { next(e); }
});

plannerRouter.delete('/obligations/:id/checks/:date', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const p = CheckParams.safeParse(req.params);
    if (!p.success) { bad(res, p.error.issues); return; }
    await run(req.rlsCtx, c => c.query(
      `DELETE FROM plan_obligation_checks WHERE obligation_id = $1 AND due_date = $2`, [p.data.id, p.data.date]));
    res.json(ok({ unticked: true }));
  } catch (e) { next(e); }
});

// ── Weekly review ─────────────────────────────────────────────────────────────

plannerRouter.get('/week', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const q = WeekQuery.safeParse(req.query);
    if (!q.success) { bad(res, q.error.issues); return; }
    const today = ttToday();
    const weekStart = q.data.week_start ?? mondayOf(today);
    const weekEnd = addDays(weekStart, 6);
    const year = Number(today.slice(0, 4));
    const quarter = quarterOf(today);
    const data = await run(req.rlsCtx, async c => {
      const week = (await c.query(
        `SELECT notes, reviewed_at FROM plan_weeks WHERE week_start = $1`, [weekStart])).rows[0] ?? { notes: null, reviewed_at: null };
      const focus = (await c.query(
        `SELECT position, title, is_done, done_at FROM plan_week_focus WHERE week_start = $1 ORDER BY position`, [weekStart])).rows;
      const due = await dueBetween(c, addDays(today, -60), addDays(today, 14), today);
      const targets = (await c.query(
        `SELECT t.id, t.goal_id, g.title AS goal_title, g.life_area, g.party_id, t.title, t.target_value, t.current_value,
                t.unit, t.is_done
           FROM plan_goal_targets t JOIN plan_goals g ON g.id = t.goal_id
          WHERE g.year = $1 AND t.quarter = $2 AND g.status = 'ACTIVE'
          ORDER BY g.life_area, g.sort_order, t.sort_order`, [year, quarter])).rows;
      return { week, focus, due, targets };
    });
    const calendar = await listMainCalendarEvents(weekStart, weekEnd);
    res.json(ok({
      week_start: weekStart, week_end: weekEnd, today, year, quarter,
      notes: data.week.notes, reviewed_at: data.week.reviewed_at,
      focus: data.focus,
      // Overdue (any time in the last 60 days) plus everything due in the next 14 days.
      due: data.due.filter(d => d.state === 'OVERDUE' || d.due_date >= today),
      targets: data.targets,
      calendar,
    }));
  } catch (e) { next(e); }
});

plannerRouter.put('/week/:week_start', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const p = WeekParams.safeParse(req.params);
    const b = WeekBody.safeParse(req.body);
    if (!p.success) { bad(res, p.error.issues); return; }
    if (!b.success) { bad(res, b.error.issues); return; }
    const reviewed = b.data.reviewed === undefined ? null : b.data.reviewed;
    const row = await run(req.rlsCtx, async c => (await c.query(
      `INSERT INTO plan_weeks (owner_id, week_start, notes, reviewed_at)
       VALUES ($1, $2, $3, CASE WHEN $4::boolean THEN now() ELSE NULL END)
       ON CONFLICT (owner_id, week_start) DO UPDATE SET
         notes = CASE WHEN $5 THEN EXCLUDED.notes ELSE plan_weeks.notes END,
         reviewed_at = CASE WHEN $4::boolean IS NULL THEN plan_weeks.reviewed_at
                            WHEN $4::boolean THEN COALESCE(plan_weeks.reviewed_at, now()) ELSE NULL END,
         last_modified_at = now()
       RETURNING week_start::text AS week_start, notes, reviewed_at`,
      [req.rlsCtx.ownerId, p.data.week_start, b.data.notes ?? null, reviewed, b.data.notes !== undefined])).rows[0]);
    res.json(ok(row));
  } catch (e) { next(e); }
});

plannerRouter.put('/week/:week_start/focus/:pos', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const p = FocusParams.safeParse(req.params);
    const b = FocusBody.safeParse(req.body);
    if (!p.success) { bad(res, p.error.issues); return; }
    if (!b.success) { bad(res, b.error.issues); return; }
    const done = b.data.is_done ?? null;
    const row = await run(req.rlsCtx, async c => (await c.query(
      `INSERT INTO plan_week_focus (owner_id, week_start, position, title, is_done, done_at)
       VALUES ($1, $2, $3, $4, COALESCE($5::boolean, false), CASE WHEN $5::boolean THEN now() ELSE NULL END)
       ON CONFLICT (owner_id, week_start, position) DO UPDATE SET
         title = EXCLUDED.title,
         is_done = COALESCE($5::boolean, plan_week_focus.is_done),
         done_at = CASE WHEN $5::boolean IS NULL THEN plan_week_focus.done_at
                        WHEN $5::boolean THEN COALESCE(plan_week_focus.done_at, now()) ELSE NULL END,
         last_modified_at = now()
       RETURNING position, title, is_done, done_at`,
      [req.rlsCtx.ownerId, p.data.week_start, p.data.pos, b.data.title, done])).rows[0]);
    res.json(ok(row));
  } catch (e) { next(e); }
});

plannerRouter.delete('/week/:week_start/focus/:pos', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const p = FocusParams.safeParse(req.params);
    if (!p.success) { bad(res, p.error.issues); return; }
    await run(req.rlsCtx, c => c.query(
      `DELETE FROM plan_week_focus WHERE week_start = $1 AND position = $2`, [p.data.week_start, p.data.pos]));
    res.json(ok({ deleted: true }));
  } catch (e) { next(e); }
});

plannerRouter.get('/calendar/status', (_req: Request, res: Response): void => {
  res.json(ok({ planner_calendar: !!plannerCalendarId(), main_calendar: !!mainCalendarId() }));
});
