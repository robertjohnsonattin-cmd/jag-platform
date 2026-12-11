/**
 * STD-03 — every route that advertises a unit reads the unit status (leasing
 * audit §4.3): the public booking page, the link preview, the WhatsApp bot's
 * greeting, the schedule-a-viewing link, the Units lists, List and the
 * stale-listing alert. Before, they all read listing_status = 'LISTED', which
 * nothing switched off when a unit was let.
 *
 * Builds a small Express app around the real routers (no auth: req.rlsCtx is
 * set directly). Every WhatsApp send, Google Calendar and MinIO call is mocked,
 * and the test DB is the only database touched.
 *
 * INTEGRATION test — needs DATABASE_URL_PROPERTIES; skips without it. Run as
 * jag_app (not a superuser) so RLS is enforced. Fixed UUIDs in the
 * 'f5000000-*' range, removed in afterAll. NEVER run against production.
 */

const OWNER = 'f5000000-0000-0000-0001-000000000001';
// The public routes and the bot read these when they load.
process.env.NOTIFY_OWNER_USER_ID = OWNER;
process.env.JAG_OWNER_ID = OWNER;
process.env.JAG_OWNER_PHONE = '18680000001';
// The webhook refuses unsigned POSTs (whatsapp-webhook-signature.test.ts), so the
// bot tests below sign their messages with this fake secret.
const WA_SECRET = 'test-app-secret-not-real';
process.env.WHATSAPP_APP_SECRET = WA_SECRET;

jest.mock('../lib/minio', () => ({
  BUCKET_PHOTOS: 'x', BUCKET_DOCUMENTS: 'x', BUCKET_SIGNED_DOCUMENTS: 'x',
  getPresignedGetUrl: jest.fn().mockResolvedValue('https://photos.test/p.jpg'),
}));
jest.mock('../lib/whatsapp', () => ({
  ...jest.requireActual('../lib/whatsapp'),
  sendTemplate: jest.fn().mockResolvedValue({}),
  sendText: jest.fn().mockResolvedValue({ messages: [{ id: 'wamid.f5-text' }] }),
  sendList: jest.fn().mockResolvedValue({ messages: [{ id: 'wamid.f5-list' }] }),
}));
jest.mock('../lib/google-calendar', () => ({
  getAvailableSlots: jest.fn().mockResolvedValue([]),
  createCalendarEvent: jest.fn().mockResolvedValue(null),
  updateCalendarEventTime: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../lib/notifications', () => ({ enqueueNotification: jest.fn().mockResolvedValue(undefined) }));

import express, { type Request, type Response, type NextFunction } from 'express';
import request from 'supertest';
import { createHmac } from 'crypto';
import { Pool, type PoolClient } from 'pg';
import { withOwnerRLS, type RLSContext } from '../middleware/rls';
import { sendText, sendList, sendTemplate } from '../lib/whatsapp';

const DB_URL = process.env.DATABASE_URL_PROPERTIES;
const describe_ = DB_URL ? describe : describe.skip;

const PROP = 'f5000000-0000-0000-0002-000000000001';
const U = (n: number) => `f5000000-0000-0000-0003-00000000000${n}`;   // units
const T = (n: number) => `f5000000-0000-0000-0004-00000000000${n}`;   // tenants
const ctx: RLSContext = { userId: OWNER, tenantId: '', isOwner: true, ownerId: OWNER };

const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const addDays = (n: number) => { const d = new Date(); d.setDate(d.getDate() + n); return iso(d); };

const waitFor = async (check: () => boolean, ms = 5000) => {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error('timed out waiting');
    await new Promise(r => setTimeout(r, 50));
  }
};

describe_('unit status in the routes — jag_properties (STD-03)', () => {
  let pool: Pool;
  let app: express.Express;
  // POST to the bot signed the way Meta signs it (X-Hub-Signature-256 over the raw body).
  const postWhatsApp = (payload: unknown) => {
    const body = JSON.stringify(payload);
    const sig = 'sha256=' + createHmac('sha256', WA_SECRET).update(body).digest('hex');
    return request(app).post('/whatsapp')
      .set('Content-Type', 'application/json').set('X-Hub-Signature-256', sig).send(body);
  };
  const tx =async <R>(fn: (c: PoolClient) => Promise<R>): Promise<R> => {
    const c = await pool.connect();
    try { return await withOwnerRLS(c, ctx, fn); } finally { c.release(); }
  };
  const q = (sql: string, params: unknown[] = []) => tx(c => c.query(sql, params));

  /** A lease straight in the given stage (as one entered before the lifecycle would be). */
  const lease = (unit: number, status: string, extra: Record<string, unknown> = {}) => q(
    `INSERT INTO prop_lease_agreements
       (owner_id, property_id, tenant_id, unit_id, lease_type, start_date, monthly_rent, security_deposit, status, vacate_date)
     VALUES ($1, $2, $3, $4, 'RESIDENTIAL', $5, 3000, 3000, $6, $7)`,
    [OWNER, PROP, T(unit), U(unit), extra.start_date ?? addDays(-60), status, extra.vacate_date ?? null]);

  beforeAll(async () => {
    pool = new Pool({ connectionString: DB_URL });
    const { publicBookingRouter, publicScheduleRouter } = await import('../routes/properties/viewings');
    const { bookPreviewRouter } = await import('../routes/properties/book-preview');
    const { unitsListRouter } = await import('../routes/properties/units-list');
    const { unitsRouter } = await import('../routes/properties/units');
    const { listingRouter, handleAlertStale } = await import('../routes/properties/listing');
    const { whatsappWebhookRouter } = await import('../routes/internal/whatsapp-webhook');

    app = express();
    // Same mount as src/index.ts: raw body kept for the HMAC check, before express.json().
    app.use('/whatsapp', express.raw({ type: 'application/json', limit: '1mb' }),
      (req: Request, _res: Response, next: NextFunction) => {
        const buf = req.body as Buffer;
        (req as Request & { rawBody?: Buffer }).rawBody = Buffer.isBuffer(buf) ? buf : Buffer.alloc(0);
        try {
          req.body = Buffer.isBuffer(buf) && buf.length ? JSON.parse(buf.toString('utf8')) : {};
        } catch {
          req.body = {};
        }
        next();
      },
      whatsappWebhookRouter);
    app.use(express.json());
    app.use((req: Request, _res: Response, next: NextFunction) => { req.rlsCtx = ctx; next(); });
    app.use('/public/book', publicBookingRouter);
    app.use('/public/schedule', publicScheduleRouter);
    app.use('/book', bookPreviewRouter);
    app.post('/properties/units/alert-stale', handleAlertStale);
    app.use('/properties/units/:id', listingRouter);
    app.use('/properties/units', unitsListRouter);
    app.use('/properties/:propertyId/units', unitsRouter);
    app.use((e: Error, _req: Request, res: Response, _next: NextFunction) => { res.status(500).json({ error: e.message }); });

    await tx(async c => {
      await c.query(
        `INSERT INTO prop_properties (id, owner_id, name, property_code, property_type, address_line1, city)
         VALUES ($1, $2, 'Routes Court', 'TEST-F5', 'RESIDENTIAL', '5 Secret Street', 'Barataria')`, [PROP, OWNER]);
      for (let i = 1; i <= 6; i++) {
        await c.query(
          `INSERT INTO prop_units (id, owner_id, property_id, unit_number, is_rented, rent_amount, notes,
                                   listing_status, listed_at, booking_slug)
           VALUES ($1, $2, $3, $4, false, 3000, 'internal note: lockbox 1234', 'LISTED', now() - interval '30 days', $5)`,
          [U(i), OWNER, PROP, `R${i}`, `f5-r${i}`]);
        await c.query(`INSERT INTO prop_property_tenants (id, owner_id, first_name, last_name, phone) VALUES ($1, $2, $3, 'Routes', $4)`,
          [T(i), OWNER, `Tenant${i}`, `1868555050${i}`]);
      }
    });
    // R1 free and listed · R2 occupied but still listed (the production drift) · R3 reserved (draft)
    // R4 let (signed) · R5 on notice, listed early · R6 marked occupied by hand
    await lease(2, 'ACTIVE');
    await lease(3, 'DRAFT', { start_date: addDays(30) });
    await lease(4, 'SIGNED', { start_date: addDays(10) });
    await lease(5, 'NOTICE', { vacate_date: addDays(20) });
    await q(`UPDATE prop_units SET is_rented = true WHERE id = $1`, [U(6)]);
  });

  afterAll(async () => {
    await tx(async c => {
      await c.query(`DELETE FROM prop_whatsapp_messages WHERE enquiry_id IN (SELECT id FROM prop_enquiries WHERE owner_id = $1)`, [OWNER]);
      await c.query(`DELETE FROM prop_enquiries WHERE owner_id = $1`, [OWNER]);
      await c.query(`DELETE FROM prop_lease_agreements WHERE owner_id = $1`, [OWNER]);
      await c.query(`DELETE FROM prop_property_tenants WHERE owner_id = $1`, [OWNER]);
      await c.query(`DELETE FROM prop_units WHERE owner_id = $1`, [OWNER]);
      await c.query(`DELETE FROM prop_properties WHERE id = $1`, [PROP]);
    });
    await pool.end();
    const { propertiesPool } = await import('../db/index');
    await propertiesPool.end();
  });

  it('shows the public booking page only for an advertised unit, and never the address or internal notes', async () => {
    const r1 = await request(app).get('/public/book/f5-r1');
    expect(r1.status).toBe(200);
    expect(r1.body.data.unit).toMatchObject({ unit_number: 'R1', city: 'Barataria', available_from: null });
    const text = JSON.stringify(r1.body);
    expect(text).not.toMatch(/Secret Street|lockbox|f5000000-0000-0000-0003/);

    for (const slug of ['f5-r2', 'f5-r3', 'f5-r4', 'f5-r6']) {
      expect((await request(app).get(`/public/book/${slug}`)).status).toBe(404);
    }
    const r5 = await request(app).get('/public/book/f5-r5');
    expect(r5.status).toBe(200);
    expect(r5.body.data.unit.available_from).toBe(addDays(21));
  });

  it('refuses a screening form for a unit that is let', async () => {
    const form = {
      prospect_name: 'Test Prospect', prospect_phone: '18685550996',
      screening_answers: {
        employment_status: 'Employed (full-time)', monthly_income_range: '$8,000 – $12,000', adults: 1, children: 0,
        has_pets: false, is_smoker: false, move_in_date: addDays(30), reason_for_moving: 'closer to work',
        consents_background_check: true, evicted_or_broke_lease: false, can_provide_references: true,
      },
    };
    const r = await request(app).post('/public/book/f5-r2').send(form);
    expect(r.status).toBe(404);
  });

  it('gives a let unit the generic link preview', async () => {
    const r1 = await request(app).get('/book/f5-r1');
    expect(r1.text).toContain('$3,000/mo');
    const r2 = await request(app).get('/book/f5-r2');
    expect(r2.text).not.toContain('$3,000/mo');
    expect(r2.text).toContain('For Rent');
  });

  it('has the WhatsApp bot offer only advertised units, with the date for one on notice', async () => {
    (sendList as jest.Mock).mockClear();
    (sendText as jest.Mock).mockClear();
    const msg = { from: '18685550999', id: 'wamid.f5-in-1', type: 'text', text: { body: 'Hi, is the apartment available?' } };
    const r = await postWhatsApp({ entry: [{ changes: [{ value: { messages: [msg] } }] }] });
    expect(r.status).toBe(200);
    await waitFor(() => (sendList as jest.Mock).mock.calls.length + (sendText as jest.Mock).mock.calls.length > 0);
    // Two advertised units (R1 free, R5 on notice), so the bot asks which one.
    const rows = (sendList as jest.Mock).mock.calls[0][0].rows as Array<{ id: string; description: string }>;
    expect(rows.map(x => x.id).sort()).toEqual([`unit_${U(1)}`, `unit_${U(5)}`]);
    expect(rows.find(x => x.id === `unit_${U(5)}`)!.description).toMatch(/· from /);
  });

  it('answers a tap on a unit that has since been let with "no longer available"', async () => {
    (sendText as jest.Mock).mockClear();
    const tap = {
      from: '18685550999', id: 'wamid.f5-in-2', type: 'interactive',
      interactive: { type: 'list_reply', list_reply: { id: `unit_${U(2)}`, title: 'Barataria' } },
    };
    await postWhatsApp({ entry: [{ changes: [{ value: { messages: [tap] } }] }] });
    await waitFor(() => (sendText as jest.Mock).mock.calls.length > 0);
    expect((sendText as jest.Mock).mock.calls[0][0].body).toMatch(/no longer available/);
  });

  it('lists each unit with its one status in both Units lists', async () => {
    const flat = await request(app).get('/properties/units').query({ property_id: PROP });
    expect(flat.status).toBe(200);
    const by = Object.fromEntries((flat.body.data as Array<Record<string, unknown>>).map(u => [u.unit_number, u]));
    expect(by.R1).toMatchObject({ unit_status: 'LISTED', advertised: true });
    expect(by.R2).toMatchObject({ unit_status: 'OCCUPIED', advertised: false });
    expect(by.R3).toMatchObject({ unit_status: 'RESERVED', advertised: false });
    expect(by.R4).toMatchObject({ unit_status: 'LET', lease_start_date: addDays(10) });
    expect(by.R5).toMatchObject({ unit_status: 'NOTICE', advertised: true, available_from: addDays(21) });
    expect(by.R6).toMatchObject({ unit_status: 'OCCUPIED', has_lease: false });

    const onlyLet = await request(app).get('/properties/units').query({ unit_status: 'LET' });
    expect((onlyLet.body.data as Array<{ unit_number: string }>).map(u => u.unit_number)).toEqual(['R4']);

    const nested = await request(app).get(`/properties/${PROP}/units`);
    expect(nested.status).toBe(200);
    expect((nested.body.data as Array<Record<string, unknown>>).find(u => u.unit_number === 'R3'))
      .toMatchObject({ unit_status: 'RESERVED' });
  });

  it('refuses to list a unit that is let, and lists one on notice as available from the day after', async () => {
    const let_ = await request(app).post(`/properties/units/${U(4)}/list`);
    expect(let_.status).toBe(409);
    expect(let_.body.code).toBe('UNIT_NOT_AVAILABLE');

    (sendTemplate as jest.Mock).mockClear();
    const early = await request(app).post(`/properties/units/${U(5)}/list`);
    expect(early.status).toBe(200);
    expect(early.body.data.available_from).toBe(addDays(21));
  });

  it('refuses to mark a leased unit vacant by hand; by hand (no lease on file) it switches the listing off', async () => {
    const leased = await request(app).patch(`/properties/${PROP}/units/${U(2)}`).send({ is_rented: false });
    expect(leased.status).toBe(409);
    expect(leased.body.code).toBe('OCCUPANCY_FOLLOWS_LEASE');
    // R6 was seeded occupied by hand with its switch still on. Marking it occupied switches it off...
    const occ = await request(app).patch(`/properties/${PROP}/units/${U(6)}`).send({ is_rented: true });
    expect(occ.status).toBe(200);
    expect(occ.body.data.listing_status).toBe('VACANT');
    // ...so marking it vacant again doesn't put it back on the market by itself.
    const vacant = await request(app).patch(`/properties/${PROP}/units/${U(6)}`).send({ is_rented: false });
    expect(vacant.status).toBe(200);
    const flat = await request(app).get('/properties/units').query({ property_id: PROP });
    expect((flat.body.data as Array<Record<string, unknown>>).find(u => u.unit_number === 'R6'))
      .toMatchObject({ unit_status: 'VACANT', advertised: false });
  });

  it('closes the schedule-a-viewing link once the unit is let', async () => {
    await q(
      `INSERT INTO prop_enquiries (owner_id, unit_id, prospect_phone, channel, stage, schedule_token, schedule_token_expires_at)
       VALUES ($1, $2, '18685550998', 'WHATSAPP', 'APPROVED', 'f5-token-let', now() + interval '2 days'),
              ($1, $3, '18685550997', 'WHATSAPP', 'APPROVED', 'f5-token-free', now() + interval '2 days')`,
      [OWNER, U(2), U(1)]);
    const closed = await request(app).get('/public/schedule/f5-token-let');
    expect(closed.status).toBe(409);
    expect(closed.body.code).toBe('UNIT_NOT_AVAILABLE');
    expect((await request(app).get('/public/schedule/f5-token-free')).status).toBe(200);
  });

  it('sends the stale-listing alert only for advertised units', async () => {
    (sendTemplate as jest.Mock).mockClear();
    const r = await request(app).post('/properties/units/alert-stale').send({ stale_days: 14 });
    expect(r.status).toBe(200);
    const units = (sendTemplate as jest.Mock).mock.calls
      .filter(c => c[0].templateName === 'jag_adv_stale_alert')
      .map(c => c[0].components[0].parameters[1].text as string).sort();
    // R1 (free) only: R5 was just listed again by the test above, R2–R4 and R6 aren't advertised.
    expect(units).toEqual(['R1']);
  });
});
