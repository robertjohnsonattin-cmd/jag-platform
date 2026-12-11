/**
 * STD-03 — Planner routes (routes/planner/index.ts) against a real jag_family database.
 *
 * Mounts the real plannerRouter with requireAuth mocked to a fixed context, so the test
 * covers validation, the RLS wrapper, the date rules and the statement checklist end to
 * end. Google is off (no GOOGLE_PLANNER_CALENDAR_ID / GOOGLE_MAIN_CALENDAR_ID), which is
 * also how the Planner must behave before Robert sets the calendars up.
 *
 * INTEGRATION test — needs DATABASE_URL_FAMILY (jag_app, 042 applied); skips without it.
 * Fixed UUIDs in the 'c7000000-*' range, removed in afterAll. NEVER run against production.
 */

const OWNER = 'c7000000-0000-0000-0001-000000000001';
const OTHER = 'c7000000-0000-0000-0001-000000000002';
let currentCtx = { userId: OWNER, tenantId: '', isOwner: true, ownerId: OWNER };

delete process.env.GOOGLE_PLANNER_CALENDAR_ID;
delete process.env.GOOGLE_MAIN_CALENDAR_ID;

jest.mock('../middleware/auth', () => ({
  requireAuth: () => (req: { rlsCtx: unknown }, _res: unknown, next: () => void) => { req.rlsCtx = currentCtx; next(); },
}));
jest.mock('../db/index', () => {
  const { Pool } = jest.requireActual('pg');
  return { familyPool: new Pool({ connectionString: process.env.DATABASE_URL_FAMILY }) };
});

import express from 'express';
import request from 'supertest';
import { familyPool } from '../db/index';
import { withOwnerRLS } from '../middleware/rls';
import { plannerRouter } from '../routes/planner/index';
import { mondayOf, ttToday, addDays, nextMonthlyDay } from '../lib/planner';

const DB_URL = process.env.DATABASE_URL_FAMILY;
const describe_ = DB_URL ? describe : describe.skip;

const ROBERT = '00000000-0000-0000-0001-000000000008';
const ACCT_SAV = 'c7000000-0000-0000-0004-000000000001';
const ACCT_OTHER = 'c7000000-0000-0000-0004-000000000002';

describe_('planner routes', () => {
  const app = express();
  app.use(express.json());
  app.use('/planner', plannerRouter);
  // Same as src/index.ts: any thrown error is a 500 — and say why, so a failure here is readable.
  app.use((e: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => { res.status(500).json({ error: e.message }); });

  const asOwner = (fn: (c: import('pg').PoolClient) => Promise<unknown>) => withOwnerRLS(familyPool, OWNER, fn);
  const cleanup = async () => {
    for (const o of [OWNER, OTHER]) {
      await withOwnerRLS(familyPool, o, async c => {
        for (const t of ['plan_week_focus', 'plan_weeks', 'plan_obligations', 'plan_goals', 'fin_accounts']) {
          await c.query(`DELETE FROM ${t} WHERE owner_id = $1`, [o]);
        }
      });
    }
  };

  beforeAll(cleanup);
  afterAll(async () => { await cleanup(); await familyPool.end(); });
  beforeEach(() => { currentCtx = { userId: OWNER, tenantId: '', isOwner: true, ownerId: OWNER }; });

  it('refuses anyone who is not the owner', async () => {
    currentCtx = { ...currentCtx, isOwner: false };
    const r = await request(app).get('/planner/goals');
    expect(r.status).toBe(403);
  });

  it('goal → quarterly target → tick it, and the goals list nests the targets', async () => {
    const g = await request(app).post('/planner/goals').send({ year: 2027, life_area: 'FINANCE', title: 'Clear the card', party_id: ROBERT });
    expect(g.status).toBe(201);
    const t = await request(app).post(`/planner/goals/${g.body.data.id}/targets`)
      .send({ quarter: 1, title: 'Pay down', target_value: 10000, current_value: 2500, unit: 'TTD' });
    expect(t.body.error ?? t.status).toBe(201);
    const done = await request(app).patch(`/planner/targets/${t.body.data.id}`).send({ is_done: true, current_value: 10000 });
    expect(done.status).toBe(200);
    expect(done.body.data.is_done).toBe(true);
    expect(done.body.data.done_at).not.toBeNull();
    const undone = await request(app).patch(`/planner/targets/${t.body.data.id}`).send({ is_done: false });
    expect(undone.body.data.done_at).toBeNull();
    const list = await request(app).get('/planner/goals?year=2027');
    expect(list.body.data.goals).toHaveLength(1);
    expect(list.body.data.goals[0].targets).toHaveLength(1);
    expect(parseFloat(list.body.data.goals[0].targets[0].current_value)).toBe(10000);
  });

  it('validation: bad life area, unknown field, empty patch', async () => {
    expect((await request(app).post('/planner/goals').send({ year: 2027, life_area: 'FUN', title: 'x' })).status).toBe(422);
    expect((await request(app).post('/planner/goals').send({ year: 2027, life_area: 'HEALTH', title: 'x', owner_id: OTHER })).status).toBe(422);
    const g = await request(app).post('/planner/goals').send({ year: 2027, life_area: 'HEALTH', title: 'Walk daily' });
    expect((await request(app).patch(`/planner/goals/${g.body.data.id}`).send({})).status).toBe(422);
  });

  it('another owner sees none of these goals and cannot change them', async () => {
    const mine = (await request(app).get('/planner/goals?year=2027')).body.data.goals;
    currentCtx = { userId: OTHER, tenantId: '', isOwner: true, ownerId: OTHER };
    expect((await request(app).get('/planner/goals?year=2027')).body.data.goals).toHaveLength(0);
    expect((await request(app).patch(`/planner/goals/${mine[0].id}`).send({ title: 'hacked' })).status).toBe(404);
    expect((await request(app).delete(`/planner/goals/${mine[0].id}`)).status).toBe(404);
  });

  it('obligations: repeats must be on day 1–28, end after start', async () => {
    const r1 = await request(app).post('/planner/obligations')
      .send({ title: 'Rent', category: 'BILL', frequency: 'MONTHLY', anchor_date: '2027-01-30' });
    expect(r1.status).toBe(422);
    const r2 = await request(app).post('/planner/obligations')
      .send({ title: 'x', category: 'BILL', frequency: 'MONTHLY', anchor_date: '2027-01-05', end_date: '2026-12-05' });
    expect(r2.status).toBe(422);
  });

  it('obligation → due list → tick a real due date (not any date) → untick', async () => {
    const today = ttToday();
    const anchor = nextMonthlyDay(today, 3); // the 3rd, this month or next
    const ob = await request(app).post('/planner/obligations')
      .send({ title: 'Landlord Business Surcharge', category: 'TAX_FILING', frequency: 'QUARTERLY', anchor_date: anchor });
    expect(ob.status).toBe(201);
    expect(ob.body.data.gcal_event_id).toBeNull(); // Google not configured → nothing pushed, no error stored
    expect(ob.body.data.gcal_error).toBeNull();

    const list = await request(app).get('/planner/obligations');
    expect(list.body.data.obligations.find((o: { id: string }) => o.id === ob.body.data.id).next_due).toBe(anchor);

    const id = ob.body.data.id;
    expect((await request(app).put(`/planner/obligations/${id}/checks/${addDays(anchor, 1)}`).send({ status: 'DONE' })).status).toBe(422);
    const tick = await request(app).put(`/planner/obligations/${id}/checks/${anchor}`).send({ status: 'DONE', note: 'filed online' });
    expect(tick.status).toBe(200);
    const due = await request(app).get(`/planner/due?from=${anchor}&to=${addDays(anchor, 200)}`);
    const items = due.body.data.items.filter((i: { obligation_id: string }) => i.obligation_id === id);
    expect(items.map((i: { state: string }) => i.state)).toEqual(['DONE', 'UPCOMING', 'UPCOMING']);
    // re-ticking the same date replaces, never duplicates
    expect((await request(app).put(`/planner/obligations/${id}/checks/${anchor}`).send({ status: 'SKIPPED' })).status).toBe(200);
    await request(app).delete(`/planner/obligations/${id}/checks/${anchor}`);
    const again = await request(app).get(`/planner/due?from=${anchor}&to=${anchor}`);
    expect(again.body.data.items.find((i: { obligation_id: string }) => i.obligation_id === id).state).not.toBe('DONE');
  });

  it('a missed due date shows as OVERDUE', async () => {
    const today = ttToday();
    const past = addDays(today, -10);
    const ob = await request(app).post('/planner/obligations')
      .send({ title: 'Licence renewal', category: 'RENEWAL', frequency: 'ONCE', anchor_date: past });
    const due = await request(app).get('/planner/due');
    expect(due.body.data.items.find((i: { obligation_id: string }) => i.obligation_id === ob.body.data.id).state).toBe('OVERDUE');
  });

  it('statement checklist: one monthly line per statement-type account, never twice', async () => {
    await asOwner(async c => {
      await c.query(
        `INSERT INTO fin_accounts (id, owner_id, owner_entity_id, account_name, institution_name, account_type, account_number_last4)
         VALUES ($1, $2, $3, 'eSavings', 'RBC', 'SAVINGS', '3841'), ($4, $2, $3, 'Cash box', 'Home', 'OTHER', NULL)`,
        [ACCT_SAV, OWNER, ROBERT, ACCT_OTHER]);
    });
    const first = await request(app).post('/planner/obligations/statement-checklist').send({ day: 5 });
    expect(first.status).toBe(200);
    expect(first.body.data.created).toBe(1);
    expect(first.body.data.first_due).toBe(nextMonthlyDay(ttToday(), 5));
    const second = await request(app).post('/planner/obligations/statement-checklist').send({});
    expect(second.body.data.created).toBe(0);
    const obs = (await request(app).get('/planner/obligations')).body.data.obligations
      .filter((o: { category: string }) => o.category === 'STATEMENT');
    expect(obs).toHaveLength(1);
    expect(obs[0].title).toBe('Statement: RBC eSavings ••3841');
    expect(obs[0].party_id).toBe(ROBERT);
  });

  it('sync-all says the calendar is not set up yet', async () => {
    const r = await request(app).post('/planner/obligations/sync-all');
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('CALENDAR_NOT_CONFIGURED');
  });

  it('weekly review: top three, notes, reviewed, and Google shown as not set up', async () => {
    const wk = mondayOf(ttToday());
    expect((await request(app).put(`/planner/week/${addDays(wk, 1)}`).send({ notes: 'x' })).status).toBe(422);
    expect((await request(app).put(`/planner/week/${wk}/focus/4`).send({ title: 'x' })).status).toBe(422);
    await request(app).put(`/planner/week/${wk}/focus/1`).send({ title: 'Write 2027 goals' });
    await request(app).put(`/planner/week/${wk}/focus/2`).send({ title: 'File LBS Q4' });
    const done = await request(app).put(`/planner/week/${wk}/focus/2`).send({ title: 'File LBS Q4', is_done: true });
    expect(done.body.data.is_done).toBe(true);
    const saved = await request(app).put(`/planner/week/${wk}`).send({ notes: 'Good week', reviewed: true });
    expect(saved.body.data.reviewed_at).not.toBeNull();
    // notes left out → kept; reviewed left out → kept
    const kept = await request(app).put(`/planner/week/${wk}`).send({});
    expect(kept.body.data.notes).toBe('Good week');
    expect(kept.body.data.reviewed_at).not.toBeNull();

    const r = await request(app).get('/planner/week');
    expect(r.status).toBe(200);
    expect(r.body.data.week_start).toBe(wk);
    expect(r.body.data.focus.map((f: { title: string }) => f.title)).toEqual(['Write 2027 goals', 'File LBS Q4']);
    expect(r.body.data.notes).toBe('Good week');
    expect(r.body.data.calendar).toEqual({ configured: false, events: [] });
    expect(r.body.data.due.some((d: { state: string }) => d.state === 'OVERDUE')).toBe(true);
  });

  it('deleting an obligation removes it and its ticks', async () => {
    const obs = (await request(app).get('/planner/obligations')).body.data.obligations;
    for (const o of obs) expect((await request(app).delete(`/planner/obligations/${o.id}`)).status).toBe(200);
    expect((await request(app).get('/planner/obligations')).body.data.obligations).toHaveLength(0);
  });
});
