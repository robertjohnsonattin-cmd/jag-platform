/**
 * STD-03 — sending a lease for e-signature, and the "already paid" option.
 *
 * The send WhatsApps the tenant the signing link and, straight after, the
 * move-in payment request (deposit + first month). skip_payment_request leaves
 * the second one out, for a tenant who paid before signing (found 2026-12-12:
 * the request went to a tenant who had already paid).
 *
 * INTEGRATION test — needs DATABASE_URL_PROPERTIES; skips without it. Run as
 * jag_app (not a superuser) so RLS is enforced. Fixed UUIDs in the
 * 'f9000000-*' range, removed in afterAll. Documenso and WhatsApp are mocked.
 * NEVER run against production.
 */

jest.mock('../lib/minio', () => ({ BUCKET_PHOTOS: 'x', BUCKET_DOCUMENTS: 'x', BUCKET_SIGNED_DOCUMENTS: 'x' }));
jest.mock('../lib/whatsapp', () => ({
  ...jest.requireActual('../lib/whatsapp'),
  sendTemplate: jest.fn().mockResolvedValue({}),
}));
jest.mock('../lib/documenso', () => ({
  createSigningSubmission: jest.fn().mockResolvedValue({
    submissionId: 'test-sub',
    embedUrls: { TENANT: 'https://sign.example/sign/tenant-token', LANDLORD: 'https://sign.example/sign/landlord-token' },
  }),
}));

import express, { type Request, type Response, type NextFunction } from 'express';
import request from 'supertest';
import { Pool, type PoolClient } from 'pg';
import { withOwnerRLS, type RLSContext } from '../middleware/rls';
import { sendTemplate } from '../lib/whatsapp';
import { createLeaseTx } from '../routes/properties/lease-lifecycle';

const DB_URL = process.env.DATABASE_URL_PROPERTIES;
const describe_ = DB_URL ? describe : describe.skip;

const OWNER = 'f9000000-0000-0000-0001-000000000001';
const PROP  = 'f9000000-0000-0000-0002-000000000001';
const UNIT  = (n: number) => `f9000000-0000-0000-0003-00000000000${n}`;
const TEN   = 'f9000000-0000-0000-0004-000000000001';
const ctx: RLSContext = { userId: OWNER, tenantId: '', isOwner: true, ownerId: OWNER };

const templatesSent = () => (sendTemplate as jest.Mock).mock.calls.map(c => (c[0] as { templateName: string }).templateName);

describe_('send lease for signing — already-paid option (STD-03)', () => {
  let pool: Pool;
  let app: express.Express;
  const tx = async <R>(fn: (c: PoolClient) => Promise<R>): Promise<R> => {
    const c = await pool.connect();
    try { return await withOwnerRLS(c, ctx, fn); } finally { c.release(); }
  };
  const draftLease = (unit: number) => tx(c => createLeaseTx(c, OWNER, PROP, {
    tenant_id: TEN, unit_id: UNIT(unit), lease_type: 'RESIDENTIAL', start_date: '2026-12-01', end_date: '2027-11-30',
    monthly_rent: 2800, security_deposit: 2800, payment_due_day: 1, currency: 'TTD',
    late_fee_type: 'PERCENT', late_fee_value: 5, late_fee_grace_days: 4,
  }));

  beforeAll(async () => {
    pool = new Pool({ connectionString: DB_URL });
    await tx(async c => {
      await c.query(
        `INSERT INTO prop_properties (id, owner_id, name, property_code, property_type, address_line1)
         VALUES ($1, $2, 'Signing House', 'TEST-F9', 'RESIDENTIAL', '9 Signing Road')`, [PROP, OWNER]);
      for (const n of [1, 2]) {
        await c.query(`INSERT INTO prop_units (id, owner_id, property_id, unit_number, is_rented, rent_amount)
                       VALUES ($1, $2, $3, $4, false, 2800)`, [UNIT(n), OWNER, PROP, `S${n}`]);
      }
      await c.query(`INSERT INTO prop_property_tenants (id, owner_id, first_name, last_name, phone)
                     VALUES ($1, $2, 'Sam', 'Signer', '18685559090')`, [TEN, OWNER]);
    });
    const { propertiesRouter } = await import('../routes/properties/properties');
    app = express();
    app.use(express.json());
    app.use((req: Request, _res: Response, next: NextFunction) => { req.rlsCtx = ctx; next(); });
    app.use('/properties', propertiesRouter);
  });

  afterAll(async () => {
    await tx(async c => {
      await c.query(`DELETE FROM prop_lease_agreements WHERE owner_id = $1`, [OWNER]);
      await c.query(`DELETE FROM prop_property_tenants WHERE owner_id = $1`, [OWNER]);
      await c.query(`DELETE FROM prop_units WHERE owner_id = $1`, [OWNER]);
      await c.query(`DELETE FROM prop_properties WHERE id = $1`, [PROP]);
    });
    await pool.end();
  });

  beforeEach(() => (sendTemplate as jest.Mock).mockClear());

  it('sends the signing link and the move-in payment request by default', async () => {
    const lease = await draftLease(1);
    const r = await request(app).post(`/properties/${PROP}/leases/${lease.id}/send-for-signing`).send({});
    expect(r.status).toBe(200);
    expect(templatesSent()).toEqual(['jag_onb_lease_ready', 'jag_onb_movein_payment_request']);
  });

  it('leaves out the payment request when the tenant has already paid', async () => {
    const lease = await draftLease(2);
    const r = await request(app).post(`/properties/${PROP}/leases/${lease.id}/send-for-signing`)
      .send({ skip_payment_request: true });
    expect(r.status).toBe(200);
    expect(templatesSent()).toEqual(['jag_onb_lease_ready']);
    const { rows: [row] } = await tx(c => c.query(`SELECT signature_status FROM prop_lease_agreements WHERE id = $1`, [lease.id]));
    expect(row.signature_status).toBe('SENT');
  });

  it('refuses unknown fields', async () => {
    const r = await request(app).post(`/properties/${PROP}/leases/${UNIT(1)}/send-for-signing`).send({ nonsense: 1 });
    expect(r.status).toBe(422);
  });
});
