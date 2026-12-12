/**
 * STD-03 — lease lifecycle stages (leasing audit §4.1, migration 067), jag_properties.
 *
 *   DRAFT ─sign─▶ SIGNED ─move-in paid + start date─▶ ACTIVE ─notice─▶ NOTICE ─end─▶ EXPIRED | TERMINATED
 *                                                       └─ past expiry, no notice ─▶ HOLDING_OVER
 *
 * Robert's rules (2026-11-25): either an e-signature or an uploaded wet-signed
 * scan makes a lease SIGNED; the rent months are created when the deposit and
 * first month's rent are recorded on the signed lease, as calendar months from
 * the lease's start month.
 *
 * INTEGRATION test — needs DATABASE_URL_PROPERTIES; skips without it. Run as
 * jag_app (not a superuser) so RLS is enforced. Fixed UUIDs in the
 * 'f3000000-*' range, removed in afterAll. NEVER run against production.
 */

jest.mock('../lib/minio', () => ({ BUCKET_PHOTOS: 'x', BUCKET_DOCUMENTS: 'x' }));
jest.mock('../lib/whatsapp', () => ({
  ...jest.requireActual('../lib/whatsapp'),
  sendTemplate: jest.fn().mockResolvedValue({}),
}));

import { Pool, type PoolClient } from 'pg';
import { withOwnerRLS, type RLSContext } from '../middleware/rls';
import {
  createLeaseTx, markLeaseSignedTx, moveInStateTx, recordMoveInTx, advanceLeaseStages,
  recordNoticeTx, withdrawNoticeTx, type NewLease, type MoveInInput,
} from '../routes/properties/lease-lifecycle';
import { endLeaseTx } from '../routes/properties/lease-changes';
import { generateRentScheduleTx } from '../routes/properties/rent-schedule';

const DB_URL = process.env.DATABASE_URL_PROPERTIES;
const describe_ = DB_URL ? describe : describe.skip;

const OWNER = 'f3000000-0000-0000-0001-000000000001';
const PROP  = 'f3000000-0000-0000-0002-000000000001';
const U = (n: number) => `f3000000-0000-0000-0003-00000000000${n}`;   // units
const T = (n: number) => `f3000000-0000-0000-0004-00000000000${n}`;   // tenants

const ctx: RLSContext = { userId: OWNER, tenantId: '', isOwner: true, ownerId: OWNER };

// Local (TT) calendar dates; the DB's "today" is TT too (TT_TODAY_SQL).
const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const now = new Date();
const addDays = (n: number) => { const d = new Date(now); d.setDate(d.getDate() + n); return iso(d); };
const firstOfMonth = (offset: number) => iso(new Date(now.getFullYear(), now.getMonth() + offset, 1));
const TODAY = addDays(0);

describe_('lease lifecycle — jag_properties (STD-03)', () => {
  let pool: Pool;
  const tx = async <R>(fn: (c: PoolClient) => Promise<R>): Promise<R> => {
    const c = await pool.connect();
    try { return await withOwnerRLS(c, ctx, fn); } finally { c.release(); }
  };
  const one = async (sql: string, params: unknown[] = []) => (await tx(c => c.query(sql, params))).rows[0];
  const lease = (id: string) => one(`SELECT * FROM prop_lease_agreements WHERE id = $1`, [id]);
  const rented = async (unit: string) => (await one(`SELECT is_rented FROM prop_units WHERE id = $1`, [unit])).is_rented as boolean;
  const months = async (leaseId: string, status?: string) => Number((await one(
    `SELECT count(*) AS n FROM prop_rent_schedule WHERE lease_id = $1 AND ($2::text IS NULL OR status = $2)`,
    [leaseId, status ?? null])).n);
  const newLease = (unit: number, over: Partial<NewLease> = {}): NewLease => ({
    tenant_id: T(unit), unit_id: U(unit), lease_type: 'RESIDENTIAL',
    start_date: firstOfMonth(0), end_date: null, monthly_rent: 3100, security_deposit: 6200,
    payment_due_day: 1, currency: 'TTD', late_fee_type: 'NONE', late_fee_value: 0, late_fee_grace_days: 0,
    ...over,
  });
  const moveIn = (amount: number, key: string, deposit?: number): MoveInInput => ({
    first_rent: { paid_amount_ttd: amount, paid_date: TODAY, payment_method: 'CASH', payment_reference: '', idempotency_key: key },
    ...(deposit ? { deposit: { amount_ttd: deposit, received_date: TODAY, payment_method: 'CASH', idempotency_key: `${key}-dep` } } : {}),
  });

  beforeAll(async () => {
    pool = new Pool({ connectionString: DB_URL });
    await tx(async c => {
      await c.query(
        `INSERT INTO prop_properties (id, owner_id, name, property_code, property_type, address_line1)
         VALUES ($1, $2, 'Lifecycle Court', 'TEST-F3', 'RESIDENTIAL', '3 Lifecycle Court')`, [PROP, OWNER]);
      for (let i = 1; i <= 7; i++) {
        await c.query(`INSERT INTO prop_units (id, owner_id, property_id, unit_number, is_rented) VALUES ($1, $2, $3, $4, false)`,
          [U(i), OWNER, PROP, `L${i}`]);
        await c.query(`INSERT INTO prop_property_tenants (id, owner_id, first_name, last_name, phone) VALUES ($1, $2, $3, 'Lifecycle', $4)`,
          [T(i), OWNER, `Tenant${i}`, `1868555030${i}`]);
      }
    });
  });

  afterAll(async () => {
    await tx(async c => {
      await c.query(`DELETE FROM prop_handover_checklists WHERE owner_id = $1`, [OWNER]);
      await c.query(`DELETE FROM prop_deposits WHERE owner_id = $1`, [OWNER]);
      await c.query(`DELETE FROM prop_rent_schedule WHERE owner_id = $1`, [OWNER]);
      await c.query(`UPDATE prop_lease_agreements SET renews_lease_id = NULL WHERE owner_id = $1`, [OWNER]);
      await c.query(`DELETE FROM prop_lease_agreements WHERE owner_id = $1`, [OWNER]);
      await c.query(`DELETE FROM prop_property_tenants WHERE owner_id = $1`, [OWNER]);
      await c.query(`DELETE FROM prop_units WHERE owner_id = $1`, [OWNER]);
      await c.query(`DELETE FROM prop_properties WHERE id = $1`, [PROP]);
    });
    await pool.end();
  });

  // ── Lease 1: the normal path, started mid-month last month ────────────────
  const start1 = iso(new Date(now.getFullYear(), now.getMonth() - 1, 15));
  const end1 = (() => { const d = new Date(now.getFullYear() + 1, now.getMonth() - 1, 14); return iso(d); })();
  const daysInStartMonth = new Date(now.getFullYear(), now.getMonth(), 0).getDate();
  const prorated = Math.round((3100 / daysInStartMonth) * (daysInStartMonth - 14) * 100) / 100;
  let L1 = '';

  it('creates a lease as a DRAFT that does not occupy the unit, and links a deposit taken earlier', async () => {
    await tx(c => c.query(
      `INSERT INTO prop_deposits (owner_id, unit_id, tenant_id, tenant_name, amount_ttd, received_date, idempotency_key)
       VALUES ($1, $2, $3, 'Tenant1 Lifecycle', 2000, $4, 'f3-dep-early')`, [OWNER, U(1), T(1), TODAY]));
    const l = await tx(c => createLeaseTx(c, OWNER, PROP, newLease(1, { start_date: start1, end_date: end1 })));
    L1 = String(l.id);
    expect(l.status).toBe('DRAFT');
    expect(await rented(U(1))).toBe(false);
    expect((await one(`SELECT lease_id FROM prop_deposits WHERE idempotency_key = 'f3-dep-early'`)).lease_id).toBe(L1);
  });

  it('refuses a move-in payment on a draft', async () => {
    await expect(tx(c => recordMoveInTx(c, OWNER, PROP, L1, moveIn(prorated, 'f3-mi-0', 4200))))
      .rejects.toMatchObject({ status: 409, code: 'LEASE_NOT_SIGNED' });
  });

  it('is SIGNED once signed, still not occupied and not billing', async () => {
    const r = await tx(c => markLeaseSignedTx(c, OWNER, L1));
    expect(r).toMatchObject({ stage: 'SIGNED', schedule_created: 0 });
    // Signing drafts the move-in (ENTRY) checklist, linked to the lease (leasing-handoffs.ts).
    expect(r.entry_checklist_id).toBeTruthy();
    expect(await rented(U(1))).toBe(false);
    expect(await months(L1)).toBe(0);
  });

  it('shows what is owed at move-in: the deposit balance and a prorated first month', async () => {
    const s = await tx(c => moveInStateTx(c, PROP, L1));
    expect(s).toMatchObject({ stage: 'SIGNED', deposit_required: 6200, deposit_held: 2000, deposit_outstanding: 4200 });
    expect(s.first_period).toMatchObject({ start: start1, is_prorated: true, amount_due: prorated });
  });

  it('refuses to start billing while part of the deposit is owed, and saves nothing', async () => {
    await expect(tx(c => recordMoveInTx(c, OWNER, PROP, L1, moveIn(prorated, 'f3-mi-1'))))
      .rejects.toMatchObject({ status: 422, code: 'DEPOSIT_OUTSTANDING' });
    expect(await months(L1)).toBe(0);
  });

  it('records the deposit and first month together, creates calendar months, and activates a started lease', async () => {
    const r = await tx(c => recordMoveInTx(c, OWNER, PROP, L1, moveIn(prorated, 'f3-mi-1', 4200)));
    expect(r.replayed).toBe(false);
    expect(r.schedule_created).toBe(13);                    // partial first month, 11 full, partial last
    expect(r.first_period).toMatchObject({ status: 'PAID', period_month: new Date(start1 + 'T12:00').getMonth() + 1 });
    expect(String(r.first_period.receipt_number)).toMatch(/^RNT-\d{4}-\d{6}$/);
    expect(String(r.deposit?.receipt_number)).toMatch(/^DEP-\d{4}-\d{6}$/);
    expect(r.deposit_held).toBe(6200);
    const l = await lease(L1);
    expect(l.status).toBe('ACTIVE');
    expect(l.move_in_paid_at).not.toBeNull();
    expect(await rented(U(1))).toBe(true);
  });

  it('treats the same move-in request again as a replay, and refuses a different one', async () => {
    const before = Number((await one(`SELECT count(*) AS n FROM prop_deposits WHERE lease_id = $1`, [L1])).n);
    const again = await tx(c => recordMoveInTx(c, OWNER, PROP, L1, moveIn(prorated, 'f3-mi-1', 4200)));
    expect(again.replayed).toBe(true);
    expect(Number((await one(`SELECT count(*) AS n FROM prop_deposits WHERE lease_id = $1`, [L1])).n)).toBe(before);
    await expect(tx(c => recordMoveInTx(c, OWNER, PROP, L1, moveIn(999, 'f3-mi-2'))))
      .rejects.toMatchObject({ status: 409, code: 'MOVE_IN_ALREADY_RECORDED' });
  });

  it('keeps a future lease SIGNED after move-in; the daily check activates it on its start date', async () => {
    const l = await tx(c => createLeaseTx(c, OWNER, PROP, newLease(2, { start_date: addDays(10), security_deposit: 0 })));
    const L2 = String(l.id);
    await tx(c => markLeaseSignedTx(c, OWNER, L2));
    await tx(c => recordMoveInTx(c, OWNER, PROP, L2, moveIn(3100, 'f3-mi-L2')));
    expect((await lease(L2)).status).toBe('SIGNED');
    expect(await rented(U(2))).toBe(false);
    // The start date arrives.
    await tx(c => c.query(`UPDATE prop_lease_agreements SET start_date = $2 WHERE id = $1`, [L2, addDays(-1)]));
    const sweep = await tx(c => advanceLeaseStages(c, OWNER));
    expect(sweep.activated).toBeGreaterThanOrEqual(1);
    expect((await lease(L2)).status).toBe('ACTIVE');
    expect(await rented(U(2))).toBe(true);
  });

  it('turns an ACTIVE lease past its end date with no notice into HOLDING_OVER, still billed monthly', async () => {
    const l = await tx(c => createLeaseTx(c, OWNER, PROP, newLease(3, {
      start_date: firstOfMonth(-12), end_date: iso(new Date(now.getFullYear(), now.getMonth() - 1, 0)), security_deposit: 0 })));
    const L3 = String(l.id);
    await tx(async c => {
      await c.query(`UPDATE prop_lease_agreements SET status = 'ACTIVE', move_in_paid_at = now() WHERE id = $1`, [L3]);
      await generateRentScheduleTx(c, OWNER, L3);
    });
    const billedBefore = await months(L3);
    expect(billedBefore).toBe(11);                          // through the end of the month before last
    const sweep = await tx(c => advanceLeaseStages(c, OWNER));
    expect((await lease(L3)).status).toBe('HOLDING_OVER');
    expect(sweep.holding_over).toBeGreaterThanOrEqual(1);
    expect(await months(L3)).toBeGreaterThan(billedBefore + 10);   // rolling 12 months ahead
    expect(await rented(U(3))).toBe(true);
  });

  it('expires a lease superseded by its signed renewal and waives the months both would bill', async () => {
    // Old lease on unit 4: ended last month, holding over and billing this month on.
    const old = await tx(c => createLeaseTx(c, OWNER, PROP, newLease(4, {
      start_date: firstOfMonth(-12), end_date: iso(new Date(now.getFullYear(), now.getMonth(), 0)), security_deposit: 0 })));
    const OLD = String(old.id);
    await tx(async c => {
      await c.query(`UPDATE prop_lease_agreements SET status = 'ACTIVE', move_in_paid_at = now() WHERE id = $1`, [OLD]);
      await generateRentScheduleTx(c, OWNER, OLD);
      await advanceLeaseStages(c, OWNER);                   // → HOLDING_OVER, months rolled ahead
    });
    expect((await lease(OLD)).status).toBe('HOLDING_OVER');

    // The renewal starts on the 1st of this month and is signed now.
    const renewal = await tx(c => createLeaseTx(c, OWNER, PROP, newLease(4, { start_date: firstOfMonth(0), end_date: null, monthly_rent: 3300 })));
    const NEW = String(renewal.id);
    await tx(c => c.query(`UPDATE prop_lease_agreements SET renews_lease_id = $2 WHERE id = $1`, [NEW, OLD]));
    const signed = await tx(c => markLeaseSignedTx(c, OWNER, NEW));
    expect(signed.schedule_created).toBeGreaterThan(0);     // a renewal bills from signature: no move-in
    expect(signed.stage).toBe('ACTIVE');
    expect((await lease(OLD)).status).toBe('EXPIRED');
    const overlap = await one(
      `SELECT count(*) FILTER (WHERE status <> 'WAIVED') AS billed FROM prop_rent_schedule
        WHERE lease_id = $1 AND make_date(period_year, period_month, 1) >= $2::date`, [OLD, firstOfMonth(0)]);
    expect(Number(overlap.billed)).toBe(0);
    expect(await rented(U(4))).toBe(true);
  });

  it('puts a running lease on notice: later months waived, EXIT checklist drafted, still occupied', async () => {
    const vacate = iso(new Date(now.getFullYear(), now.getMonth() + 2, 0));   // end of next month
    const r = await tx(c => recordNoticeTx(c, PROP, L1, { vacate_date: vacate, note: 'by WhatsApp' }));
    expect(r.lease.status).toBe('NOTICE');
    expect(r.waived_periods).toBeGreaterThan(0);
    expect(r.exit_checklist_id).toBeTruthy();
    expect(await rented(U(1))).toBe(true);
    await expect(tx(c => recordNoticeTx(c, PROP, L1, { vacate_date: vacate })))
      .rejects.toMatchObject({ status: 409, code: 'ALREADY_ON_NOTICE' });
  });

  it('withdraws the notice: the months come back and the untouched EXIT checklist goes', async () => {
    const waivedBefore = await months(L1, 'WAIVED');
    const r = await tx(c => withdrawNoticeTx(c, PROP, L1));
    expect(r.lease.status).toBe('ACTIVE');
    expect(r.restored_periods).toBe(waivedBefore);
    expect(await months(L1, 'WAIVED')).toBe(0);
    expect(Number((await one(`SELECT count(*) AS n FROM prop_handover_checklists WHERE lease_id = $1 AND type = 'EXIT'`, [L1])).n)).toBe(0);
  });

  it('refuses End lease on a draft, and cancels a signed lease before move-in', async () => {
    const d = await tx(c => createLeaseTx(c, OWNER, PROP, newLease(5)));
    await expect(tx(c => endLeaseTx(c, PROP, String(d.id), { end_date: TODAY })))
      .rejects.toMatchObject({ status: 409, code: 'LEASE_NOT_SIGNED' });

    const s = await tx(c => createLeaseTx(c, OWNER, PROP, newLease(6, { start_date: addDays(30), security_deposit: 0 })));
    const S = String(s.id);
    await tx(c => markLeaseSignedTx(c, OWNER, S));
    await tx(c => recordMoveInTx(c, OWNER, PROP, S, moveIn(3100, 'f3-mi-S')));
    const r = await tx(c => endLeaseTx(c, PROP, S, { end_date: TODAY }));
    expect(r.lease.status).toBe('TERMINATED');
    expect(String(r.lease.notes)).toContain('Cancelled before move-in');
    expect(r.open_periods).toBe(0);                         // every unpaid month waived; the paid first one stays
    expect(await months(S, 'PAID')).toBe(1);
    expect(await rented(U(6))).toBe(false);
  });
});
