/**
 * STD-03 — leasing hand-offs (docs/leasing-flow-audit-2026-12.md, Phase 1; migration 068).
 *
 *   enquiry ─▶ application ─[set up lease]─▶ tenant + DRAFT lease ─sign─▶ ENTRY checklist
 *                                                     ACTIVE ─90 days before end─▶ renewal notice
 *   enquiry with no contact for 30 days ─▶ WITHDRAWN (NO_RESPONSE_30D)
 *
 * INTEGRATION test — needs DATABASE_URL_PROPERTIES; skips without it. Run as
 * jag_app (not a superuser) so RLS is enforced. Fixed UUIDs in the
 * 'f8000000-*' range, removed in afterAll. NEVER run against production.
 */

jest.mock('../lib/minio', () => ({ BUCKET_PHOTOS: 'x', BUCKET_DOCUMENTS: 'x', BUCKET_SIGNED_DOCUMENTS: 'x' }));
jest.mock('../lib/whatsapp', () => ({
  ...jest.requireActual('../lib/whatsapp'),
  sendTemplate: jest.fn().mockResolvedValue({}),
}));

import express, { type Request, type Response, type NextFunction } from 'express';
import request from 'supertest';
import { Pool, type PoolClient } from 'pg';
import { withOwnerRLS, type RLSContext } from '../middleware/rls';
import { sendTemplate } from '../lib/whatsapp';
import {
  setUpLeaseFromApplicationTx, createTenantFromApplicationTx, declineOtherApplicantsTx,
  reopenApplicationTx, HandoffError,
} from '../routes/properties/leasing-handoffs';
import { createLeaseTx, markLeaseSignedTx, advanceLeaseStages } from '../routes/properties/lease-lifecycle';
import {
  createRenewalNoticesTx, closeStaleEnquiriesTx, upcomingHandoversTx, STALE_REASON,
} from '../lib/leasing-handoffs';

const DB_URL = process.env.DATABASE_URL_PROPERTIES;
const describe_ = DB_URL ? describe : describe.skip;

const OWNER = 'f8000000-0000-0000-0001-000000000001';
const PROP  = 'f8000000-0000-0000-0002-000000000001';
const U = (n: number) => `f8000000-0000-0000-0003-0000000000${String(n).padStart(2, '0')}`;  // units
const T = (n: number) => `f8000000-0000-0000-0004-0000000000${String(n).padStart(2, '0')}`;  // tenants
const E = (n: number) => `f8000000-0000-0000-0005-0000000000${String(n).padStart(2, '0')}`;  // enquiries
const A = (n: number) => `f8000000-0000-0000-0006-0000000000${String(n).padStart(2, '0')}`;  // applications

const ctx: RLSContext = { userId: OWNER, tenantId: '', isOwner: true, ownerId: OWNER };

const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const addDays = (n: number) => { const d = new Date(); d.setDate(d.getDate() + n); return iso(d); };
const now = new Date();
const firstOfNextMonth = iso(new Date(now.getFullYear(), now.getMonth() + 1, 1));

describe_('leasing hand-offs — jag_properties (STD-03)', () => {
  let pool: Pool;
  const tx = async <R>(fn: (c: PoolClient) => Promise<R>): Promise<R> => {
    const c = await pool.connect();
    try { return await withOwnerRLS(c, ctx, fn); } finally { c.release(); }
  };
  const one = async (sql: string, params: unknown[] = []) => (await tx(c => c.query(sql, params))).rows[0];
  const count = async (sql: string, params: unknown[] = []) => Number((await one(sql, params)).n);

  const enquiry = (n: number, unit: number, phone: string, stage = 'APPLICATION_RECEIVED', lastContactDaysAgo = 1) =>
    tx(c => c.query(
      `INSERT INTO prop_enquiries (id, owner_id, unit_id, property_id, prospect_name, prospect_phone, channel, stage, last_contact_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'WHATSAPP', $7, now() - make_interval(days => $8), now() - make_interval(days => $8))`,
      [E(n), OWNER, U(unit), PROP, `Prospect ${n}`, phone, stage, lastContactDaysAgo]));
  const application = (n: number, unit: number, fullName: string, phone: string, status = 'PENDING', enquiryN: number | null = n) =>
    tx(c => c.query(
      `INSERT INTO prop_applications (id, owner_id, unit_id, enquiry_id, full_name, phone, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [A(n), OWNER, U(unit), enquiryN ? E(enquiryN) : null, fullName, phone, status]));

  let app: express.Express;

  beforeAll(async () => {
    pool = new Pool({ connectionString: DB_URL });
    await tx(async c => {
      await c.query(
        `INSERT INTO prop_properties (id, owner_id, name, property_code, property_type, address_line1)
         VALUES ($1, $2, 'Handoff House', 'TEST-F8', 'RESIDENTIAL', '8 Handoff Road')`, [PROP, OWNER]);
      for (let i = 1; i <= 12; i++) {
        await c.query(`INSERT INTO prop_units (id, owner_id, property_id, unit_number, is_rented, rent_amount)
                       VALUES ($1, $2, $3, $4, false, $5)`, [U(i), OWNER, PROP, `H${i}`, i === 4 ? null : 3500]);
      }
      // An existing tenant (from before), phone 1868 555 0909.
      await c.query(`INSERT INTO prop_property_tenants (id, owner_id, first_name, last_name, phone)
                     VALUES ($1, $2, 'Keisha', 'Existing', '18685550909')`, [T(1), OWNER]);
      await c.query(`INSERT INTO prop_property_tenants (id, owner_id, first_name, last_name, phone)
                     VALUES ($1, $2, 'Someone', 'Else', '18685550808')`, [T(2), OWNER]);
    });

    // The applications router with a signed-in owner and no auth layer.
    const { applicationsRouter } = await import('../routes/properties/applications');
    const { handoverRouter } = await import('../routes/properties/handover');
    app = express();
    app.use(express.json());
    app.use((req: Request, _res: Response, next: NextFunction) => { req.rlsCtx = ctx; next(); });
    app.use('/applications', applicationsRouter);
    app.use('/handover', handoverRouter);
  });

  afterAll(async () => {
    await tx(async c => {
      await c.query(`DELETE FROM prop_renewal_notices WHERE owner_id = $1`, [OWNER]);
      await c.query(`DELETE FROM prop_handover_checklists WHERE owner_id = $1`, [OWNER]);
      await c.query(`DELETE FROM prop_deposits WHERE owner_id = $1`, [OWNER]);
      await c.query(`DELETE FROM prop_rent_schedule WHERE owner_id = $1`, [OWNER]);
      await c.query(`UPDATE prop_lease_agreements SET renews_lease_id = NULL WHERE owner_id = $1`, [OWNER]);
      await c.query(`DELETE FROM prop_lease_agreements WHERE owner_id = $1`, [OWNER]);
      await c.query(`DELETE FROM prop_tenant_documents WHERE owner_id = $1`, [OWNER]);
      await c.query(`DELETE FROM prop_application_documents WHERE owner_id = $1`, [OWNER]);
      await c.query(`DELETE FROM prop_viewings WHERE owner_id = $1`, [OWNER]);
      await c.query(`UPDATE prop_applications SET tenant_id = NULL WHERE owner_id = $1`, [OWNER]);
      await c.query(`DELETE FROM prop_applications WHERE owner_id = $1`, [OWNER]);
      await c.query(`DELETE FROM prop_enquiries WHERE owner_id = $1`, [OWNER]);
      await c.query(`DELETE FROM prop_property_tenants WHERE owner_id = $1`, [OWNER]);
      await c.query(`DELETE FROM prop_units WHERE owner_id = $1`, [OWNER]);
      await c.query(`DELETE FROM prop_properties WHERE id = $1`, [PROP]);
    });
    await pool.end();
  });

  // ── Item 1: approve & set up lease in one step ────────────────────────────

  it('sets up a lease from an undecided application in one step', async () => {
    await enquiry(1, 1, '18685550101');
    await application(1, 1, 'Marcus Applicant', '18685550101');
    await tx(c => c.query(
      `INSERT INTO prop_application_documents (owner_id, application_id, doc_type, label, minio_object_key, file_name)
       VALUES ($1, $2, 'payslip_1', 'Payslip', 'k/payslip.pdf', 'payslip.pdf')`, [OWNER, A(1)]));

    const r = await tx(c => setUpLeaseFromApplicationTx(c, OWNER, A(1)));
    expect(r.approved_now).toBe(true);
    expect(r.application.status).toBe('APPROVED');
    expect(r.tenant_reused).toBeNull();
    expect(r.tenant.first_name).toBe('Marcus');
    expect(r.lease_created).toBe(true);
    expect(r.lease).toMatchObject({ status: 'DRAFT', unit_id: U(1), property_id: PROP, application_id: A(1), tenant_id: r.tenant.id });
    expect(parseFloat(String(r.lease.monthly_rent))).toBe(3500);
    expect(parseFloat(String(r.lease.security_deposit))).toBe(3500);           // one month
    expect(iso(new Date(r.lease.start_date as string))).toBe(firstOfNextMonth);
    // The house late-fee policy, as Add Lease defaults to.
    expect(r.lease).toMatchObject({ late_fee_type: 'PERCENT', late_fee_grace_days: 4 });
    expect(parseFloat(String(r.lease.late_fee_value))).toBe(5);

    const enq = await one(`SELECT stage, tenant_id FROM prop_enquiries WHERE id = $1`, [E(1)]);
    expect(enq).toEqual({ stage: 'CONVERTED', tenant_id: r.tenant.id });
    expect(await count(`SELECT count(*) AS n FROM prop_tenant_documents WHERE application_id = $1 AND doc_type = 'payslip'`, [A(1)])).toBe(1);
  });

  it('is safe to repeat: same tenant, same draft, documents not copied twice', async () => {
    const first = await one(`SELECT tenant_id FROM prop_applications WHERE id = $1`, [A(1)]);
    const r = await tx(c => setUpLeaseFromApplicationTx(c, OWNER, A(1), { monthly_rent: 9999 }));
    expect(r.lease_created).toBe(false);
    expect(r.approved_now).toBe(false);
    expect(r.tenant.id).toBe(first.tenant_id);
    expect(r.tenant_reused).toBe('APPLICATION');
    expect(await count(`SELECT count(*) AS n FROM prop_lease_agreements WHERE application_id = $1`, [A(1)])).toBe(1);
    expect(await count(`SELECT count(*) AS n FROM prop_property_tenants WHERE owner_id = $1 AND first_name = 'Marcus'`, [OWNER])).toBe(1);
    expect(await count(`SELECT count(*) AS n FROM prop_tenant_documents WHERE application_id = $1`, [A(1)])).toBe(1);

    const again = await tx(c => createTenantFromApplicationTx(c, OWNER, A(1)));
    expect(again.tenant.id).toBe(first.tenant_id);
    expect(again.docs_copied).toBe(0);
  });

  it('reuses an existing tenant with the same phone and first name, but not a different person on the same number', async () => {
    await application(2, 2, 'Keisha Existing', '868-555-0909', 'APPROVED', null);
    const r = await tx(c => createTenantFromApplicationTx(c, OWNER, A(2)));
    expect(r.reused).toBe('MATCHED');
    expect(r.tenant.id).toBe(T(1));

    await application(3, 3, 'Different Person', '18685550808', 'APPROVED', null);
    const r2 = await tx(c => createTenantFromApplicationTx(c, OWNER, A(3)));
    expect(r2.reused).toBeNull();
    expect(r2.tenant.id).not.toBe(T(2));
  });

  it('asks for the rent when the unit has no asking rent, and takes it when given', async () => {
    await application(4, 4, 'Rent Needed', '18685550404', 'APPROVED', null);
    await expect(tx(c => setUpLeaseFromApplicationTx(c, OWNER, A(4))))
      .rejects.toMatchObject({ status: 422, code: 'RENT_REQUIRED' });
    const r = await tx(c => setUpLeaseFromApplicationTx(c, OWNER, A(4), { monthly_rent: 2800, start_date: addDays(10) }));
    expect(parseFloat(String(r.lease.monthly_rent))).toBe(2800);
    expect(parseFloat(String(r.lease.security_deposit))).toBe(2800);
  });

  it("refuses when the unit already has someone else's lease", async () => {
    await tx(c => createLeaseTx(c, OWNER, PROP, {
      tenant_id: T(2), unit_id: U(5), lease_type: 'RESIDENTIAL', start_date: addDays(5), end_date: null,
      monthly_rent: 3000, security_deposit: 3000, payment_due_day: 1, currency: 'TTD',
      late_fee_type: 'NONE', late_fee_value: 0, late_fee_grace_days: 0,
    }));
    await application(5, 5, 'Too Late', '18685550505', 'APPROVED', null);
    await expect(tx(c => setUpLeaseFromApplicationTx(c, OWNER, A(5))))
      .rejects.toMatchObject({ status: 409, code: 'UNIT_TAKEN' });
  });

  it("uses the applicant's own lease on the unit from before 068 instead of opening a duplicate", async () => {
    // Found live 2026-12-12: an applicant already let the unit under a lease with no application_id.
    const old = await tx(c => createLeaseTx(c, OWNER, PROP, {
      tenant_id: T(1), unit_id: U(9), lease_type: 'RESIDENTIAL', start_date: addDays(-30), end_date: null,
      monthly_rent: 3500, security_deposit: 3500, payment_due_day: 1, currency: 'TTD',
      late_fee_type: 'NONE', late_fee_value: 0, late_fee_grace_days: 0,
    }));
    await application(12, 9, 'Keisha Existing', '18685550909', 'APPROVED', null);
    await tx(c => c.query(`UPDATE prop_applications SET tenant_id = $2 WHERE id = $1`, [A(12), T(1)]));

    // The list and detail already show that lease before anything is clicked.
    const list = await request(app).get('/applications');
    expect(list.body.data.find((a: { id: string }) => a.id === A(12))?.lease_status).toBe('DRAFT');
    const detail = await request(app).get(`/applications/${A(12)}`);
    expect(detail.body.data.lease_id).toBe(old.id);

    const r = await tx(c => setUpLeaseFromApplicationTx(c, OWNER, A(12)));
    expect(r.lease_created).toBe(false);
    expect(r.lease).toMatchObject({ id: old.id, application_id: A(12) });             // linked, not copied
    expect(await count(`SELECT count(*) AS n FROM prop_lease_agreements WHERE unit_id = $1`, [U(9)])).toBe(1);
    await expect(tx(c => reopenApplicationTx(c, A(12)))).rejects.toMatchObject({ code: 'HAS_LEASE' });
  });

  it('declines the other undecided applicants for the unit, and only them', async () => {
    await enquiry(6, 6, '18685550606');
    await enquiry(7, 6, '18685550607');
    await application(6, 6, 'Chosen One', '18685550606');
    await application(7, 6, 'Runner Up', '18685550607');
    await application(8, 6, 'Withdrew Earlier', '18685550608', 'WITHDRAWN', null);
    await application(9, 7, 'Other Unit', '18685550609', 'PENDING', null);

    await tx(c => setUpLeaseFromApplicationTx(c, OWNER, A(6)));
    const declined = await tx(c => declineOtherApplicantsTx(c, OWNER, A(6)));
    expect(declined.map(d => d.id)).toEqual([A(7)]);
    expect((await one(`SELECT status, rejection_reason FROM prop_applications WHERE id = $1`, [A(7)])).status).toBe('REJECTED');
    expect((await one(`SELECT stage FROM prop_enquiries WHERE id = $1`, [E(7)])).stage).toBe('REJECTED');
    expect((await one(`SELECT status FROM prop_applications WHERE id = $1`, [A(8)])).status).toBe('WITHDRAWN');
    expect((await one(`SELECT status FROM prop_applications WHERE id = $1`, [A(9)])).status).toBe('PENDING');
  });

  // ── Item 2: decisions are made once; Reopen changes them ──────────────────

  it('refuses a second decision through the route, and reopens a rejected one', async () => {
    const again = await request(app).post(`/applications/${A(7)}/decide`).send({ decision: 'APPROVED', notify_applicant: false });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('ALREADY_DECIDED');
    expect((await one(`SELECT status FROM prop_applications WHERE id = $1`, [A(7)])).status).toBe('REJECTED');

    const reopened = await request(app).post(`/applications/${A(7)}/reopen`).send({});
    expect(reopened.status).toBe(200);
    expect(reopened.body.data.status).toBe('UNDER_REVIEW');
    expect((await one(`SELECT stage FROM prop_enquiries WHERE id = $1`, [E(7)])).stage).toBe('SCREENING');

    const decided = await request(app).post(`/applications/${A(7)}/decide`).send({ decision: 'REJECTED', notify_applicant: false });
    expect(decided.status).toBe(200);
  });

  it('will not reopen an application that already has a lease', async () => {
    await expect(tx(c => reopenApplicationTx(c, A(6)))).rejects.toBeInstanceOf(HandoffError);
    const res = await request(app).post(`/applications/${A(6)}/reopen`).send({});
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('HAS_LEASE');
  });

  it('set-up-lease route: declines and WhatsApps the others when asked, 200 on repeat', async () => {
    await application(10, 8, 'Route Chosen', '18685550610', 'PENDING', null);
    await application(11, 8, 'Route Other', '18685550611', 'PENDING', null);
    (sendTemplate as jest.Mock).mockClear();

    const res = await request(app).post(`/applications/${A(10)}/set-up-lease`)
      .send({ decline_others: true, notify_applicant: false });
    expect(res.status).toBe(201);
    expect(res.body.data.lease.status).toBe('DRAFT');
    expect(res.body.data.declined).toEqual([{ id: A(11), full_name: 'Route Other' }]);
    expect(res.body.data.declined_notified).toBe(1);
    const sent = (sendTemplate as jest.Mock).mock.calls.map(c => c[0].templateName);
    expect(sent).toEqual(['jag_enq_declined']);

    const repeat = await request(app).post(`/applications/${A(10)}/set-up-lease`).send({});
    expect(repeat.status).toBe(200);
    expect(repeat.body.data.lease.id).toBe(res.body.data.lease.id);

    const bad = await request(app).post(`/applications/${A(10)}/set-up-lease`).send({ monthly_rent: -1 });
    expect(bad.status).toBe(422);
  });

  // ── Item 4: move-in checklist on signing; coming-up list ──────────────────

  it('drafts the ENTRY checklist when the lease is signed, reusing one drafted earlier for the unit', async () => {
    const lease = await one(`SELECT * FROM prop_lease_agreements WHERE application_id = $1`, [A(1)]);
    const r = await tx(c => markLeaseSignedTx(c, OWNER, String(lease.id)));
    expect(r.entry_checklist_id).toBeTruthy();
    const hc = await one(`SELECT type, lease_id, tenant_id, unit_id FROM prop_handover_checklists WHERE id = $1`, [r.entry_checklist_id]);
    expect(hc).toEqual({ type: 'ENTRY', lease_id: lease.id, tenant_id: lease.tenant_id, unit_id: U(1) });

    // Unit 4: a checklist started before the lease existed is linked, not duplicated.
    const early = await one(`INSERT INTO prop_handover_checklists (owner_id, unit_id, type) VALUES ($1, $2, 'ENTRY') RETURNING id`, [OWNER, U(4)]);
    const l4 = await one(`SELECT id FROM prop_lease_agreements WHERE application_id = $1`, [A(4)]);
    const r4 = await tx(c => markLeaseSignedTx(c, OWNER, String(l4.id)));
    expect(r4.entry_checklist_id).toBe(early.id);
    expect(await count(`SELECT count(*) AS n FROM prop_handover_checklists WHERE unit_id = $1 AND type = 'ENTRY'`, [U(4)])).toBe(1);
  });

  it('lists signed leases not yet moved in under Coming up, with their checklist', async () => {
    const res = await request(app).get('/handover/upcoming?days=60');
    expect(res.status).toBe(200);
    const mine = (res.body.data as Array<Record<string, unknown>>).filter(r => r.property_id === PROP);
    const units = mine.map(r => r.unit_number).sort();
    expect(units).toEqual(['H1', 'H4']);
    expect(mine.every(r => r.kind === 'MOVE_IN' && r.checklist_id && r.checklist_completed === false)).toBe(true);

    const direct = await tx(c => upcomingHandoversTx(c, 1));
    // H4 starts in 10 days and H1 on the 1st of next month, so a 1-day window drops both unless the 1st is tomorrow.
    expect(direct.filter(r => r.property_id === PROP && r.unit_number === 'H4')).toHaveLength(0);
  });

  // ── Item 5: renewals start 90 days out ────────────────────────────────────

  it('opens one renewal notice 90 days before a fixed-term lease ends, and only once', async () => {
    const mk = (unit: number, tenant: number, end: string) => tx(async c => {
      const l = await createLeaseTx(c, OWNER, PROP, {
        tenant_id: T(tenant), unit_id: U(unit), lease_type: 'RESIDENTIAL', start_date: addDays(-300), end_date: end,
        monthly_rent: 3000, security_deposit: 3000, payment_due_day: 1, currency: 'TTD',
        late_fee_type: 'NONE', late_fee_value: 0, late_fee_grace_days: 0,
      });
      await c.query(`UPDATE prop_lease_agreements SET status = 'ACTIVE', move_in_paid_at = now() WHERE id = $1`, [l.id]);
      return String(l.id);
    });
    const soon = await mk(9, 1, addDays(60));
    const later = await mk(10, 2, addDays(120));
    const renewed = await mk(11, 2, addDays(45));
    await tx(c => c.query(
      `INSERT INTO prop_lease_agreements (owner_id, property_id, tenant_id, unit_id, start_date, monthly_rent, status, renews_lease_id)
       VALUES ($1, $2, $3, $4, $5, 3000, 'DRAFT', $6)`, [OWNER, PROP, T(2), U(11), addDays(46), renewed]));

    expect(await tx(c => createRenewalNoticesTx(c, OWNER))).toBe(1);
    expect(await tx(c => createRenewalNoticesTx(c, OWNER))).toBe(0);
    expect(await count(`SELECT count(*) AS n FROM prop_renewal_notices WHERE lease_id = $1`, [soon])).toBe(1);
    expect(await count(`SELECT count(*) AS n FROM prop_renewal_notices WHERE lease_id = ANY($1::uuid[])`, [[later, renewed]])).toBe(0);
  });

  // ── Item 6: stale enquiries close themselves ──────────────────────────────

  it('closes enquiries waiting on the prospect after 30 days, and nothing else', async () => {
    await enquiry(20, 12, '18685552020', 'NEW_LEAD', 40);          // closes
    await enquiry(21, 12, '18685552121', 'APPLICATION_SENT', 45);  // closes
    await enquiry(22, 12, '18685552222', 'SCREENING', 60);         // waiting on Robert: stays
    await enquiry(23, 12, '18685552323', 'NEW_LEAD', 10);          // recent: stays
    await enquiry(24, 12, '18685552424', 'VIEWING_SCHEDULED', 40); // viewing still to come: stays
    await tx(c => c.query(
      `INSERT INTO prop_viewings (owner_id, enquiry_id, unit_id, scheduled_at) VALUES ($1, $2, $3, now() + interval '2 days')`,
      [OWNER, E(24), U(12)]));

    const closed = await tx(c => closeStaleEnquiriesTx(c, OWNER));
    expect(closed).toBe(2);
    const rows = (await tx(c => c.query(
      `SELECT id, stage, closed_reason, closed_at IS NOT NULL AS closed FROM prop_enquiries WHERE id = ANY($1::uuid[]) ORDER BY id`,
      [[E(20), E(21), E(22), E(23), E(24)]]))).rows;
    expect(rows.map(r => [r.stage, r.closed_reason])).toEqual([
      ['WITHDRAWN', STALE_REASON], ['WITHDRAWN', STALE_REASON], ['SCREENING', null], ['NEW_LEAD', null], ['VIEWING_SCHEDULED', null],
    ]);
  });

  it('the daily lease check runs both and reports them', async () => {
    const r = await tx(c => advanceLeaseStages(c, OWNER));
    expect(r).toHaveProperty('renewal_notices', 0);
    expect(r).toHaveProperty('stale_enquiries_closed', 0);
  });
});
