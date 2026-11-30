/**
 * STD-03 — one status per unit (leasing audit §4.3), jag_properties.
 *
 *   VACANT → LISTED → RESERVED (draft lease) → LET (signed) → OCCUPIED → NOTICE → VACANT
 *
 * Worked out from the leases and the listing switch (lib/unit-status.ts).
 * What matters most: a unit that is let or lived in is never advertised, a lease
 * ending never re-advertises a unit by itself, and a unit on notice can be
 * advertised early.
 *
 * INTEGRATION test — needs DATABASE_URL_PROPERTIES; skips without it. Run as
 * jag_app (not a superuser) so RLS is enforced. Fixed UUIDs in the
 * 'f4000000-*' range, removed in afterAll. NEVER run against production.
 */

jest.mock('../lib/minio', () => ({ BUCKET_PHOTOS: 'x', BUCKET_DOCUMENTS: 'x' }));
jest.mock('../lib/whatsapp', () => ({
  ...jest.requireActual('../lib/whatsapp'),
  sendTemplate: jest.fn().mockResolvedValue({}),
}));

import { Pool, type PoolClient } from 'pg';
import { withOwnerRLS, type RLSContext } from '../middleware/rls';
import {
  createLeaseTx, markLeaseSignedTx, advanceLeaseStages, recordNoticeTx, withdrawNoticeTx, type NewLease,
} from '../routes/properties/lease-lifecycle';
import { unitStateTx, unlistTakenUnitsTx, notListableReason, type UnitState } from '../lib/unit-status';

const DB_URL = process.env.DATABASE_URL_PROPERTIES;
const describe_ = DB_URL ? describe : describe.skip;

const OWNER = 'f4000000-0000-0000-0001-000000000001';
const PROP  = 'f4000000-0000-0000-0002-000000000001';
const U = (n: number) => `f4000000-0000-0000-0003-00000000000${n}`;   // units
const T = (n: number) => `f4000000-0000-0000-0004-00000000000${n}`;   // tenants

const ctx: RLSContext = { userId: OWNER, tenantId: '', isOwner: true, ownerId: OWNER };

const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const now = new Date();
const addDays = (n: number) => { const d = new Date(now); d.setDate(d.getDate() + n); return iso(d); };
const firstOfMonth = (offset: number) => iso(new Date(now.getFullYear(), now.getMonth() + offset, 1));

describe_('unit status — jag_properties (STD-03)', () => {
  let pool: Pool;
  const tx = async <R>(fn: (c: PoolClient) => Promise<R>): Promise<R> => {
    const c = await pool.connect();
    try { return await withOwnerRLS(c, ctx, fn); } finally { c.release(); }
  };
  const one = async (sql: string, params: unknown[] = []) => (await tx(c => c.query(sql, params))).rows[0];
  const state = async (unit: string) => (await tx(c => unitStateTx(c, unit))) as UnitState;
  const switchOf = async (unit: string) => String((await one(`SELECT listing_status FROM prop_units WHERE id = $1`, [unit])).listing_status);
  const switchOn = (unit: string) => tx(c => c.query(
    `UPDATE prop_units SET listing_status = 'LISTED', listed_at = now(), booking_slug = $2 WHERE id = $1`, [unit, `f4-${unit.slice(-2)}`]));
  const newLease = (unit: number, tenant = unit, over: Partial<NewLease> = {}): NewLease => ({
    tenant_id: T(tenant), unit_id: U(unit), lease_type: 'RESIDENTIAL',
    start_date: firstOfMonth(-2), end_date: null, monthly_rent: 3000, security_deposit: 3000,
    payment_due_day: 1, currency: 'TTD', late_fee_type: 'NONE', late_fee_value: 0, late_fee_grace_days: 0,
    ...over,
  });
  /** A lease already lived in, set straight to ACTIVE (as one from before the lifecycle would be). */
  const activeLease = async (unit: number) => {
    const l = await tx(c => createLeaseTx(c, OWNER, PROP, newLease(unit)));
    await tx(c => c.query(`UPDATE prop_lease_agreements SET status = 'ACTIVE' WHERE id = $1`, [l.id]));
    return String(l.id);
  };

  beforeAll(async () => {
    pool = new Pool({ connectionString: DB_URL });
    await tx(async c => {
      await c.query(
        `INSERT INTO prop_properties (id, owner_id, name, property_code, property_type, address_line1)
         VALUES ($1, $2, 'Status Court', 'TEST-F4', 'RESIDENTIAL', '4 Status Court')`, [PROP, OWNER]);
      for (let i = 1; i <= 7; i++) {
        await c.query(`INSERT INTO prop_units (id, owner_id, property_id, unit_number, is_rented) VALUES ($1, $2, $3, $4, false)`,
          [U(i), OWNER, PROP, `S${i}`]);
        await c.query(`INSERT INTO prop_property_tenants (id, owner_id, first_name, last_name, phone) VALUES ($1, $2, $3, 'Status', $4)`,
          [T(i), OWNER, `Tenant${i}`, `1868555040${i}`]);
      }
    });
  });

  afterAll(async () => {
    await tx(async c => {
      await c.query(`DELETE FROM prop_handover_checklists WHERE owner_id = $1`, [OWNER]);
      await c.query(`DELETE FROM prop_rent_schedule WHERE owner_id = $1`, [OWNER]);
      await c.query(`DELETE FROM prop_lease_agreements WHERE owner_id = $1`, [OWNER]);
      await c.query(`DELETE FROM prop_property_tenants WHERE owner_id = $1`, [OWNER]);
      await c.query(`DELETE FROM prop_units WHERE owner_id = $1`, [OWNER]);
      await c.query(`DELETE FROM prop_properties WHERE id = $1`, [PROP]);
    });
    await pool.end();
  });

  it('shows a unit with nothing on it as VACANT, and LISTED (advertised) once switched on', async () => {
    expect(await state(U(1))).toMatchObject({ unit_status: 'VACANT', advertised: false, available: true, has_lease: false });
    await switchOn(U(1));
    expect(await state(U(1))).toMatchObject({ unit_status: 'LISTED', advertised: true, available: true });
  });

  it('marks a unit occupied by hand as OCCUPIED with no lease, and switches its listing off', async () => {
    await tx(c => c.query(`UPDATE prop_units SET is_rented = true WHERE id = $1`, [U(1)]));
    const s = await state(U(1));
    expect(s).toMatchObject({ unit_status: 'OCCUPIED', has_lease: false, advertised: false, available: false });
    expect(notListableReason(s)).toMatch(/no lease on file/);
    expect(await tx(c => unlistTakenUnitsTx(c, U(1)))).toEqual([U(1)]);
    expect(await switchOf(U(1))).toBe('VACANT');
  });

  it('reserves a listed unit while a draft lease exists, and puts it back on the market if the draft is deleted', async () => {
    await switchOn(U(2));
    const draft = await tx(c => createLeaseTx(c, OWNER, PROP, newLease(2, 2, { start_date: firstOfMonth(1) })));
    const s = await state(U(2));
    expect(s).toMatchObject({ unit_status: 'RESERVED', advertised: false, available: false, has_lease: true });
    expect(notListableReason(s)).toMatch(/draft lease/);
    // The daily check leaves the switch alone: a draft can still fall through.
    await tx(c => advanceLeaseStages(c, OWNER));
    expect(await switchOf(U(2))).toBe('LISTED');

    await tx(c => c.query(`DELETE FROM prop_lease_agreements WHERE id = $1`, [draft.id]));
    expect(await state(U(2))).toMatchObject({ unit_status: 'LISTED', advertised: true });
  });

  it('takes a unit off the market when its lease is signed, and keeps it off after the lease ends', async () => {
    await switchOn(U(3));
    const l = await tx(c => createLeaseTx(c, OWNER, PROP, newLease(3, 3, { start_date: firstOfMonth(1) })));
    await tx(c => markLeaseSignedTx(c, OWNER, String(l.id)));
    const s = await state(U(3));
    expect(s).toMatchObject({ unit_status: 'LET', advertised: false, available: false });
    expect(notListableReason(s)).toMatch(/signed lease/);
    expect(await switchOf(U(3))).toBe('VACANT');

    // Ending a lease never re-advertises the unit by itself.
    await tx(c => c.query(`UPDATE prop_lease_agreements SET status = 'TERMINATED' WHERE id = $1`, [l.id]));
    expect(await state(U(3))).toMatchObject({ unit_status: 'VACANT', advertised: false, available: true, has_lease: false });
  });

  it('never advertises an occupied unit, and the daily check switches off one still listed (the production case)', async () => {
    await activeLease(4);
    await switchOn(U(4));
    const s = await state(U(4));
    expect(s).toMatchObject({ unit_status: 'OCCUPIED', advertised: false, available: false, has_lease: true });
    expect(notListableReason(s)).toMatch(/occupied/);

    const sweep = await tx(c => advanceLeaseStages(c, OWNER));
    expect(sweep.unlisted).toBeGreaterThanOrEqual(1);
    expect(await switchOf(U(4))).toBe('VACANT');
  });

  it('lets a unit on notice be listed early, available from the day after the tenant leaves', async () => {
    const l = await activeLease(5);
    await tx(c => recordNoticeTx(c, PROP, l, { vacate_date: addDays(20) }));
    let s = await state(U(5));
    expect(s).toMatchObject({ unit_status: 'NOTICE', next_tenant: null, available: true, advertised: false, available_from: addDays(21) });
    expect(notListableReason(s)).toBeNull();

    await switchOn(U(5));
    expect((await state(U(5))).advertised).toBe(true);
    // The daily check leaves early advertising alone.
    await tx(c => advanceLeaseStages(c, OWNER));
    expect(await switchOf(U(5))).toBe('LISTED');

    // The next tenant signs: off the market, the unit stays on notice.
    const next = await tx(c => createLeaseTx(c, OWNER, PROP, newLease(5, 7, { start_date: addDays(22) })));
    s = await state(U(5));
    expect(s).toMatchObject({ unit_status: 'NOTICE', next_tenant: 'DRAFT', advertised: false, available: false });
    await tx(c => markLeaseSignedTx(c, OWNER, String(next.id)));
    s = await state(U(5));
    expect(s).toMatchObject({ unit_status: 'NOTICE', next_tenant: 'SIGNED', advertised: false, available: false });
    expect(notListableReason(s)).toMatch(/next tenant/);
    expect(await switchOf(U(5))).toBe('VACANT');
  });

  it('shows a unit whose tenant was due out already as free now (no available-from date)', async () => {
    const l = await activeLease(6);
    await tx(c => recordNoticeTx(c, PROP, l, { vacate_date: addDays(-1) }));
    expect(await state(U(6))).toMatchObject({ unit_status: 'NOTICE', available: true, available_from: null });
  });

  it('stops early advertising when the notice is withdrawn', async () => {
    const lid = String((await one(`SELECT id FROM prop_lease_agreements WHERE unit_id = $1`, [U(6)])).id);
    await switchOn(U(6));
    expect((await state(U(6))).advertised).toBe(true);
    await tx(c => withdrawNoticeTx(c, PROP, lid));
    expect(await state(U(6))).toMatchObject({ unit_status: 'OCCUPIED', advertised: false });
    expect(await switchOf(U(6))).toBe('VACANT');
  });

  it('never shows another owner a unit status (RLS)', async () => {
    const other: RLSContext = { userId: 'f4000000-0000-0000-0001-000000000099', tenantId: '', isOwner: true, ownerId: 'f4000000-0000-0000-0001-000000000099' };
    const c = await pool.connect();
    try {
      expect(await withOwnerRLS(c, other, cc => unitStateTx(cc, U(1)))).toBeNull();
      expect(await withOwnerRLS(c, other, cc => unlistTakenUnitsTx(cc))).toEqual([]);
    } finally { c.release(); }
  });
});
