/**
 * STD-03 — leasing audit fixes (docs/leasing-audit-2026-11.md §2), jag_properties.
 *
 * Three of the eight bugs were queries naming columns that don't exist
 * (tenant_phone / tenant_name / rent_amount_ttd on prop_lease_agreements). They
 * typechecked and failed only at runtime, so the point of this suite is to run
 * the real SQL against a schema built from every migration:
 *   - tenant-lookup: findTenantByPhone (last-7 match on phone/phone2),
 *     depositRecipient, checklistLease
 *   - doc-numbers: receipt / ticket numbers continue from MAX, never repeat
 *   - lease-changes: delete refused with history; edit rebuilds only untouched
 *     periods; signed lease terms locked; end waives later periods + frees unit
 *   - rent-schedule: month-to-month lease gets 12 periods (was 0); the D-5
 *     reminder selects only periods due exactly 5 days out, once
 *   - the smaller §2 items: receipts escape names and print real dates; a
 *     double-tapped payment is one payment and one WhatsApp receipt; a PAID or
 *     WAIVED month refuses a second payment; LATE no longer depends on a
 *     WhatsApp send; D+7 / D+14 escalations catch up on a missed run, once
 *
 * INTEGRATION test — needs DATABASE_URL_PROPERTIES; skips without it.
 *   DATABASE_URL_PROPERTIES=postgresql://jag_app:pw@localhost:5432/jag_properties npm run test -- leasing-fixes
 * Run as jag_app (not a superuser) so RLS is enforced. Fixed UUIDs in the
 * 'f2000000-*' range, removed in afterAll. NEVER run against production.
 */

// Route modules import the MinIO client, which demands credentials at load
// time. Nothing here touches storage.
jest.mock('../lib/minio', () => ({ BUCKET_PHOTOS: 'x', BUCKET_DOCUMENTS: 'x' }));
// Recording a payment sends the tenant a WhatsApp receipt. Capture it, never send it.
jest.mock('../lib/whatsapp', () => ({
  ...jest.requireActual('../lib/whatsapp'),
  sendTemplate: jest.fn().mockResolvedValue({}),
}));

import { Pool, type PoolClient } from 'pg';
import { withOwnerRLS, type RLSContext } from '../middleware/rls';
import { propertiesPool } from '../db/index';
import { sendTemplate } from '../lib/whatsapp';
import { findTenantByPhone, depositRecipient, checklistLease } from '../lib/tenant-lookup';
import { nextDocNumber, ttYear } from '../lib/doc-numbers';
import { deleteLeaseTx, updateLeaseTx, endLeaseTx } from '../routes/properties/lease-changes';
import {
  generateRentScheduleTx, d5ReminderCandidates, markLatePeriods, arrearsEscalationCandidates,
  recordRentPayment, generateRentReceiptHtml, type RecordPaymentInput,
} from '../routes/properties/rent-schedule';
import { generateDepositReceiptHtml } from '../routes/properties/deposits';

const DB_URL = process.env.DATABASE_URL_PROPERTIES;
const describe_ = DB_URL ? describe : describe.skip;

const OWNER = 'f2000000-0000-0000-0001-000000000001';
const PROP  = 'f2000000-0000-0000-0002-000000000001';
const U = (n: number) => `f2000000-0000-0000-0003-00000000000${n}`;   // units
const T = (n: number) => `f2000000-0000-0000-0004-00000000000${n}`;   // tenants
const L = (n: number) => `f2000000-0000-0000-0005-00000000000${n}`;   // leases
const APP = 'f2000000-0000-0000-0006-000000000001';
const RS = (n: number) => `f2000000-0000-0000-0007-00000000000${n}`;  // rent periods
const YEAR = ttYear();

const ctx: RLSContext = { userId: OWNER, tenantId: '', isOwner: true, ownerId: OWNER };

describe_('leasing audit fixes — jag_properties (STD-03)', () => {
  let pool: Pool;
  const tx = async <R>(fn: (c: PoolClient) => Promise<R>): Promise<R> => {
    const c = await pool.connect();
    try { return await withOwnerRLS(c, ctx, fn); } finally { c.release(); }
  };
  const lease = (id: string, tenant: string, unit: string, start: string, end: string | null, extra = '') =>
    tx(c => c.query(
      `INSERT INTO prop_lease_agreements (id, owner_id, property_id, tenant_id, unit_id, start_date, end_date, monthly_rent, status ${extra ? ', signature_status' : ''})
       VALUES ($1, $2, $3, $4, $5, $6, $7, 2000, 'ACTIVE' ${extra ? `, '${extra}'` : ''})`,
      [id, OWNER, PROP, tenant, unit, start, end]));
  const periods = (leaseId: string) => tx(c => c.query(
    `SELECT period_year, period_month, status, amount_due_ttd::float8 AS amount, receipt_number
       FROM prop_rent_schedule WHERE lease_id = $1 ORDER BY period_year, period_month`, [leaseId]).then(r => r.rows));

  beforeAll(async () => {
    pool = new Pool({ connectionString: DB_URL });
    await tx(async c => {
      await c.query(
        `INSERT INTO prop_properties (id, owner_id, name, property_code, property_type, address_line1)
         VALUES ($1, $2, 'Audit Terrace', 'TEST-F2', 'RESIDENTIAL', '2 Audit Terrace')`, [PROP, OWNER]);
      for (let i = 1; i <= 8; i++) {
        await c.query(`INSERT INTO prop_units (id, owner_id, property_id, unit_number, is_rented) VALUES ($1, $2, $3, $4, true)`,
          [U(i), OWNER, PROP, `A${i}`]);
      }
      // Typed by hand, the way real tenants are — never the E.164 digits Meta sends.
      await c.query(
        `INSERT INTO prop_property_tenants (id, owner_id, first_name, last_name, phone, phone2) VALUES
           ($1, $3, 'Tara',  'Tenant',  '+1-868-555-0199', NULL),
           ($2, $3, 'Omar',  'Oldtenant', '868-555-0177', '1-868-555-0188')`,
        [T(1), T(2), OWNER]);
      await c.query(
        `INSERT INTO prop_property_tenants (id, owner_id, first_name, phone) VALUES
           ($1, $4, 'Edit', '18685550101'), ($2, $4, 'Signed', '18685550102'), ($3, $4, 'Ender', '18685550103')`,
        [T(3), T(4), T(5), OWNER]);
      await c.query(
        `INSERT INTO prop_applications (id, owner_id, unit_id, full_name, phone, status)
         VALUES ($1, $2, $3, 'Appy Applicant', '18685550144', 'APPROVED')`, [APP, OWNER, U(8)]);
    });
    await lease(L(1), T(1), U(1), '2026-01-01', '2026-12-31');                 // Tara, ACTIVE
    await lease(L(2), T(2), U(2), '2025-01-01', '2025-12-31');                 // Omar, set EXPIRED below
    await tx(c => c.query(`UPDATE prop_lease_agreements SET status = 'EXPIRED' WHERE id = $1`, [L(2)]));
  });

  afterAll(async () => {
    await tx(async c => {
      await c.query(`DELETE FROM prop_maintenance_tickets WHERE owner_id = $1`, [OWNER]);
      await c.query(`DELETE FROM prop_wa_pending_approvals WHERE owner_id = $1`, [OWNER]);
      await c.query(`DELETE FROM prop_rent_schedule WHERE owner_id = $1`, [OWNER]);
      await c.query(`DELETE FROM prop_lease_agreements WHERE owner_id = $1`, [OWNER]);
      await c.query(`DELETE FROM prop_applications WHERE owner_id = $1`, [OWNER]);
      await c.query(`DELETE FROM prop_property_tenants WHERE owner_id = $1`, [OWNER]);
      await c.query(`DELETE FROM prop_units WHERE owner_id = $1`, [OWNER]);
      await c.query(`DELETE FROM prop_properties WHERE id = $1`, [PROP]);
    });
    await pool.end();
    await propertiesPool.end();         // recordRentPayment uses the app's own pool
  });

  // ── Bug #4: WhatsApp tenant match ──────────────────────────────────────────

  it('finds a hand-typed tenant from the bare digits Meta sends', async () => {
    const m = await tx(c => findTenantByPhone(c, '18685550199'));
    expect(m).toMatchObject({ tenant_id: T(1), lease_id: L(1), lease_status: 'ACTIVE', tenant_name: 'Tara Tenant', unit_number: 'A1' });
  });

  it('matches on phone2 too, and reports a former tenant as not ACTIVE', async () => {
    const m = await tx(c => findTenantByPhone(c, '18685550188'));
    expect(m).toMatchObject({ tenant_id: T(2), lease_status: 'EXPIRED' });
  });

  it('does not match a prospect or a too-short number', async () => {
    expect(await tx(c => findTenantByPhone(c, '18685550111'))).toBeNull();
    expect(await tx(c => findTenantByPhone(c, '0199'))).toBeNull();
  });

  // ── Bugs #1–3: recipient lookups use real columns ──────────────────────────

  it('resolves a deposit receipt recipient: tenant, then application, then the unit lease', async () => {
    expect(await tx(c => depositRecipient(c, { tenant_id: T(1), unit_id: U(1) })))
      .toEqual({ tenant_phone: '+1-868-555-0199', tenant_name: 'Tara Tenant' });
    expect(await tx(c => depositRecipient(c, { application_id: APP, unit_id: U(8) })))
      .toEqual({ tenant_phone: '18685550144', tenant_name: 'Appy Applicant' });
    expect(await tx(c => depositRecipient(c, { unit_id: U(1) })))
      .toEqual({ tenant_phone: '+1-868-555-0199', tenant_name: 'Tara Tenant' });
  });

  it('finds the welcome-pack lease for a checklist drafted before the lease (no lease_id)', async () => {
    const r = await tx(c => checklistLease(c, { lease_id: null, tenant_id: T(1), unit_id: U(1) }));
    expect(r).toMatchObject({ lease_id: L(1), tenant_phone: '+1-868-555-0199', unit_number: 'A1', property_name: 'Audit Terrace' });
    expect(parseFloat(String(r?.monthly_rent))).toBe(2000);
  });

  // ── Bug #6: document numbers ───────────────────────────────────────────────

  it('continues rent receipt numbers from the highest issued — even past old duplicates', async () => {
    await tx(c => c.query(
      `INSERT INTO prop_rent_schedule (owner_id, lease_id, unit_id, tenant_name, period_year, period_month, due_date, amount_due_ttd, status, receipt_number, idempotency_key)
       VALUES ($1, $2, $3, 'Tara', 2040, 1, '2040-01-01', 2000, 'PAID', $4, 'f2-dup-1'),
              ($1, $2, $3, 'Tara', 2040, 2, '2040-02-01', 2000, 'PAID', $4, 'f2-dup-2')`,
      [OWNER, L(1), U(1), `RNT-${YEAR}-000024`]));
    const a = await tx(c => nextDocNumber(c, 'RENT_RECEIPT'));
    expect(a).toBe(`RNT-${YEAR}-000025`);
  });

  it('numbers tickets from MAX and ignores MNT-LEGACY refs', async () => {
    await tx(c => c.query(
      `INSERT INTO prop_maintenance_tickets (owner_id, unit_id, ticket_ref, category, description, priority) VALUES
         ($1, $2, 'MNT-LEGACY-0099', 'OTHER', 'legacy', 'P3'),
         ($1, $2, $3, 'OTHER', 'current', 'P3')`, [OWNER, U(1), `MNT-${YEAR}-0007`]));
    expect(await tx(c => nextDocNumber(c, 'TICKET_REF'))).toBe(`MNT-${YEAR}-0008`);
  });

  // ── Bug #8: delete / edit / end ────────────────────────────────────────────

  it('refuses to delete a lease with a paid period, listing why', async () => {
    await lease(L(3), T(3), U(3), '2027-01-01', '2027-06-30');
    await tx(c => generateRentScheduleTx(c, OWNER, L(3)));
    await tx(c => c.query(
      `UPDATE prop_rent_schedule SET status = 'PAID', paid_amount_ttd = 2000, paid_date = '2027-01-01', receipt_number = 'RNT-T-1'
        WHERE lease_id = $1 AND period_month = 1`, [L(3)]));
    await expect(tx(c => deleteLeaseTx(c, PROP, L(3)))).rejects.toMatchObject({
      status: 409, code: 'LEASE_HAS_HISTORY', blocking: { paid_rent_periods: 1 },
    });
    expect(await periods(L(3))).toHaveLength(6);        // nothing was removed
  });

  it('still deletes a lease created by mistake (unpaid periods only)', async () => {
    await lease(L(6), T(3), U(6), '2027-01-01', '2027-03-31');
    await tx(c => generateRentScheduleTx(c, OWNER, L(6)));
    await tx(c => deleteLeaseTx(c, PROP, L(6)));
    expect(await periods(L(6))).toHaveLength(0);
    const { rows: [u] } = await tx(c => c.query(`SELECT is_rented FROM prop_units WHERE id = $1`, [U(6)]));
    expect(u.is_rented).toBe(false);
  });

  it('edits rent and rebuilds only the periods nothing has happened on', async () => {
    // L(3): Jan PAID (above). Make Feb LATE, then raise the rent.
    await tx(c => c.query(`UPDATE prop_rent_schedule SET status = 'LATE' WHERE lease_id = $1 AND period_month = 2`, [L(3)]));
    const r = await tx(c => updateLeaseTx(c, OWNER, PROP, L(3), { monthly_rent: 2500 }));
    expect(r.schedule).toEqual({ removed: 4, created: 4, kept: 2 });
    const p = await periods(L(3));
    expect(p.map(x => [x.period_month, x.status, x.amount])).toEqual([
      [1, 'PAID', 2000], [2, 'LATE', 2000],
      [3, 'UPCOMING', 2500], [4, 'UPCOMING', 2500], [5, 'UPCOMING', 2500], [6, 'UPCOMING', 2500],
    ]);
  });

  it("locks a signed lease's terms but still allows notes", async () => {
    await lease(L(4), T(4), U(4), '2027-01-01', '2027-12-31', 'SIGNED');
    await expect(tx(c => updateLeaseTx(c, OWNER, PROP, L(4), { monthly_rent: 9999 })))
      .rejects.toMatchObject({ status: 409, code: 'LEASE_SIGNED' });
    const r = await tx(c => updateLeaseTx(c, OWNER, PROP, L(4), { notes: 'Keys at office' }));
    expect(r.lease.notes).toBe('Keys at office');
    expect(r.schedule).toBeNull();
    // and a signed lease can't be deleted either
    await expect(tx(c => deleteLeaseTx(c, PROP, L(4)))).rejects.toMatchObject({ status: 409, blocking: { signed_agreement: 1 } });
  });

  it('ends a lease: later periods waived, earlier ones kept, unit freed', async () => {
    await lease(L(5), T(5), U(5), '2026-01-01', '2027-12-31');
    await tx(c => generateRentScheduleTx(c, OWNER, L(5)));           // 24 periods
    await expect(tx(c => endLeaseTx(c, PROP, L(5), { end_date: '2999-01-01' })))
      .rejects.toMatchObject({ status: 422 });                        // future date refused
    const r = await tx(c => endLeaseTx(c, PROP, L(5), { end_date: '2026-06-30' }));
    expect(r.lease.status).toBe('TERMINATED');                        // before the agreed end
    expect(String(r.lease.notes)).toContain('agreement end date was 2027-12-31');
    expect(r.waived_periods).toBe(18);                                // Jul 2026 – Dec 2027
    expect(r.open_periods).toBe(6);                                   // Jan – Jun 2026, unpaid
    const { rows: [u] } = await tx(c => c.query(`SELECT is_rented FROM prop_units WHERE id = $1`, [U(5)]));
    expect(u.is_rented).toBe(false);
    await expect(tx(c => endLeaseTx(c, PROP, L(5), { end_date: '2026-06-30' })))
      .rejects.toMatchObject({ status: 409, code: 'LEASE_ALREADY_ENDED' });
  });

  // ── Rent schedule ──────────────────────────────────────────────────────────

  it('schedules a month-to-month lease 12 months ahead instead of zero', async () => {
    await lease(L(7), T(3), U(7), '2030-03-15', null);
    const created = await tx(c => generateRentScheduleTx(c, OWNER, L(7)));
    expect(created).toBe(12);                                          // Mar 2030 – Feb 2031
    const p = await periods(L(7));
    expect([p[0].period_year, p[0].period_month, p[11].period_year, p[11].period_month]).toEqual([2030, 3, 2031, 2]);
  });

  it('picks D-5 reminders only for periods due exactly 5 days out, not yet reminded, not late', async () => {
    await tx(c => c.query(
      `INSERT INTO prop_rent_schedule (owner_id, lease_id, unit_id, tenant_name, tenant_phone, period_year, period_month, due_date, amount_due_ttd, status, reminder_d5_sent_at, idempotency_key)
       VALUES ($1, $2, $3, 'Tara', '18685550199', 2041, 1, CURRENT_DATE + 5, 2000, 'UPCOMING', NULL,  'f2-d5-yes'),
              ($1, $2, $3, 'Tara', '18685550199', 2041, 2, CURRENT_DATE + 3, 2000, 'UPCOMING', NULL,  'f2-d5-too-close'),
              ($1, $2, $3, 'Tara', '18685550199', 2041, 3, CURRENT_DATE - 20, 2000, 'LATE',    NULL,  'f2-d5-late'),
              ($1, $2, $3, 'Tara', '18685550199', 2041, 4, CURRENT_DATE + 5, 2000, 'REMINDER_SENT', now(), 'f2-d5-sent')`,
      [OWNER, L(1), U(1)]));
    const rows = await tx(c => d5ReminderCandidates(c, OWNER));
    // Only this test's 2041 rows — other leases in the suite can't be relied on
    // to have nothing due on whatever date the suite happens to run.
    expect(rows.filter(r => r['period_year'] === 2041).map(r => r['period_month'])).toEqual([1]);
  });

  // ── The smaller §2 items ───────────────────────────────────────────────────
  // Each test uses its own period_year on Tara's lease, so nothing collides.

  /** One rent period on L(1). `due` is SQL: a quoted date or e.g. "CURRENT_DATE - 9". */
  const addPeriod = (year: number, month: number, due: string, status = 'UPCOMING', id: string | null = null, name = 'Tara Tenant') =>
    tx(c => c.query(
      `INSERT INTO prop_rent_schedule (id, owner_id, lease_id, unit_id, tenant_name, tenant_phone, period_year, period_month,
                                       due_date, amount_due_ttd, status, idempotency_key)
       VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4, $5, '18685550199', $6, $7, ${due}, 2000, $8, $9)
       RETURNING id`,
      [id, OWNER, L(1), U(1), name, year, month, status, `f2-${year}-${month}`]).then(r => String(r.rows[0].id)));
  const statusesFor = (year: number) => tx(c => c.query(
    `SELECT period_month, status FROM prop_rent_schedule WHERE owner_id = $1 AND period_year = $2 ORDER BY period_month`,
    [OWNER, year]).then(r => r.rows.map(x => [x.period_month, x.status])));
  const pay = (over: Partial<RecordPaymentInput> = {}): RecordPaymentInput => ({
    paid_amount_ttd: 2000, paid_date: '2042-02-02', payment_method: 'BANK_TRANSFER',
    payment_reference: '', idempotency_key: 'k-1', ...over,
  });
  const lastSend = () => {
    const calls = (sendTemplate as jest.Mock).mock.calls;
    return JSON.stringify(calls[calls.length - 1]);
  };

  it('escapes the rent receipt and prints the paid date as YYYY-MM-DD', async () => {
    // Tenant names reach the period from the public application form.
    await addPeriod(2042, 1, `'2042-01-01'`, 'UPCOMING', RS(1), '<img src=x onerror="alert(1)">');
    const row = await recordRentPayment(OWNER, RS(1), pay({ paid_date: '2042-01-03', payment_reference: 'R&D <b>' }));
    const html = generateRentReceiptHtml(row!);
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;');
    expect(html).toContain('R&amp;D &lt;b&gt;');
    expect(html).toContain('<td>2042-01-03</td>');
    expect(html).not.toContain('GMT');
    // and the WhatsApp receipt carries the same plain date
    expect(lastSend()).toContain('"2042-01-03"');
    expect(lastSend()).not.toContain('T00:00:00');
  });

  it('escapes the deposit receipt too', () => {
    const html = generateDepositReceiptHtml({
      receipt_number: 'DEP-2042-000001', received_date: new Date(2042, 0, 5),
      tenant_name: '<script>alert(1)</script>', property_name: 'Hall & Sons', unit_number: 'A1',
      amount_ttd: '4000.00', months_equivalent: 2, payment_method: 'CASH',
      reference_number: null, held_in_account: '"Scotia" savings',
    });
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('Hall &amp; Sons');
    expect(html).toContain('&quot;Scotia&quot; savings');
    expect(html).toContain('<td>2042-01-05</td>');
  });

  it('treats a double tap as one payment: one receipt number, one WhatsApp receipt', async () => {
    await addPeriod(2042, 2, `'2042-02-01'`, 'UPCOMING', RS(2));
    (sendTemplate as jest.Mock).mockClear();
    const [a, b] = await Promise.all([recordRentPayment(OWNER, RS(2), pay()), recordRentPayment(OWNER, RS(2), pay())]);
    expect(a!.receipt_number).toBe(b!.receipt_number);
    expect([a!.replayed, b!.replayed].filter(Boolean)).toHaveLength(1);
    const later = await recordRentPayment(OWNER, RS(2), pay());          // a retry after a dropped connection
    expect(later).toMatchObject({ receipt_number: a!.receipt_number, replayed: true });
    expect(sendTemplate).toHaveBeenCalledTimes(1);
  });

  it('refuses a different payment on a PAID month, and any payment on a WAIVED one', async () => {
    await expect(recordRentPayment(OWNER, RS(2), pay({ paid_amount_ttd: 1500, idempotency_key: 'k-2' })))
      .rejects.toMatchObject({ status: 409, code: 'ALREADY_PAID' });
    await addPeriod(2042, 3, `'2042-03-01'`, 'WAIVED', RS(3));
    await expect(recordRentPayment(OWNER, RS(3), pay({ idempotency_key: 'k-3' })))
      .rejects.toMatchObject({ status: 409, code: 'PERIOD_WAIVED' });
  });

  it('still records over a PARTIAL month (amount replaced, as before), but not twice', async () => {
    await addPeriod(2042, 4, `'2042-04-01'`, 'UPCOMING', RS(4));
    (sendTemplate as jest.Mock).mockClear();
    const first = await recordRentPayment(OWNER, RS(4), pay({ paid_amount_ttd: 800, idempotency_key: 'k-4a' }));
    expect(first).toMatchObject({ status: 'PARTIAL', replayed: false });
    expect(await recordRentPayment(OWNER, RS(4), pay({ paid_amount_ttd: 800, idempotency_key: 'k-4a' })))
      .toMatchObject({ status: 'PARTIAL', replayed: true });
    expect(await recordRentPayment(OWNER, RS(4), pay({ paid_amount_ttd: 2000, idempotency_key: 'k-4b' })))
      .toMatchObject({ status: 'PAID', replayed: false });
    expect(sendTemplate).toHaveBeenCalledTimes(2);                     // partial receipt, then full receipt
  });

  it('marks unpaid months LATE once past due, whether or not a WhatsApp went out', async () => {
    await addPeriod(2043, 1, 'CURRENT_DATE - 1');                     // the D+1 send never happened
    await addPeriod(2043, 2, 'CURRENT_DATE - 30', 'REMINDER_SENT');
    await addPeriod(2043, 3, 'CURRENT_DATE');                         // due today: not late yet
    await addPeriod(2043, 4, 'CURRENT_DATE - 3', 'PAID');
    await addPeriod(2043, 5, 'CURRENT_DATE - 3', 'PARTIAL');
    await addPeriod(2043, 6, 'CURRENT_DATE - 3', 'WAIVED');
    await tx(c => markLatePeriods(c, OWNER));
    expect(await statusesFor(2043)).toEqual([
      [1, 'LATE'], [2, 'LATE'], [3, 'UPCOMING'], [4, 'PAID'], [5, 'PARTIAL'], [6, 'WAIVED'],
    ]);
  });

  it('catches up a missed D+7 / D+14 run, raises each once, and skips a month with a slip awaiting review', async () => {
    await addPeriod(2044, 1, 'CURRENT_DATE - 9', 'LATE');             // D+7 run missed; caught up on D+9
    await addPeriod(2044, 2, 'CURRENT_DATE - 40', 'LATE');            // too old for either window
    const dismissed = await addPeriod(2044, 3, 'CURRENT_DATE - 9', 'LATE');
    await tx(c => c.query(
      `INSERT INTO prop_wa_pending_approvals (owner_id, approval_type, template_name, to_phone, context_label, related_id, status)
       VALUES ($1, 'RENT_FORMAL_DEMAND', 'jag_rent_formal_demand', '18685550199', 'test', $2, 'DISMISSED')`, [OWNER, dismissed]));
    const slip = await addPeriod(2044, 4, 'CURRENT_DATE - 9', 'LATE');
    await tx(c => c.query(`UPDATE prop_rent_schedule SET ocr_review_needed = true WHERE id = $1`, [slip]));
    await addPeriod(2044, 5, 'CURRENT_DATE - 16', 'LATE');            // in D+14's window, past D+7's
    const months = (rows: Record<string, unknown>[]) =>
      rows.filter(r => r['period_year'] === 2044).map(r => r['period_month']);
    expect(months(await tx(c => arrearsEscalationCandidates(c, OWNER, 7, 'RENT_FORMAL_DEMAND')))).toEqual([1]);
    expect(months(await tx(c => arrearsEscalationCandidates(c, OWNER, 14, 'RENT_LEGAL_NOTICE')))).toEqual([5]);
  });
});
