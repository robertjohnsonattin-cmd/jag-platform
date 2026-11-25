/**
 * STD-03 — off-platform intake (jag_properties).
 *
 * A prospect who dealt with the owner by phone / personal WhatsApp never touches
 * the public booking or /apply links, so before this there was no way to record
 * their viewing or application. Covers:
 *   - logViewingTx (POST /properties/viewings): COMPLETED row, every automated
 *     message pre-stamped so the reminder crons and send-post-viewing-links can
 *     never message the prospect; enquiry advanced to VIEWED, never regressed.
 *   - createApplicationTx (POST /properties/applications): 047 Enter Once fields
 *     persisted; linked enquiry advanced to APPLICATION_RECEIVED.
 *   - owner isolation: another owner's enquiry is NOT_FOUND.
 *
 * INTEGRATION test — needs DATABASE_URL_PROPERTIES; skips without it.
 *   DATABASE_URL_PROPERTIES=postgresql://jag_app:pw@localhost:5432/jag_properties npm run test -- manual-intake
 * Fixed UUIDs in the 'f1000000-*' range, cleaned up in afterAll. NEVER run against production.
 */

// The route modules import the MinIO client, which demands credentials at load
// time. Nothing here touches storage — stub it so the suite can load (and skip
// cleanly) without them.
jest.mock('../lib/minio', () => ({ BUCKET_PHOTOS: 'x', BUCKET_DOCUMENTS: 'x' }));

import { Pool } from 'pg';
import { withOwnerRLS, type RLSContext } from '../middleware/rls';
import { logViewingTx } from '../routes/properties/viewings';
import { createApplicationTx } from '../routes/properties/applications';

const DB_URL = process.env.DATABASE_URL_PROPERTIES;
const describe_ = DB_URL ? describe : describe.skip;

const OWNER    = 'f1000000-0000-0000-0001-000000000001';
const STRANGER = 'f1000000-0000-0000-0001-000000000002';
const PROP     = 'f1000000-0000-0000-0002-000000000001';
const UNIT     = 'f1000000-0000-0000-0003-000000000001';
const ENQ      = 'f1000000-0000-0000-0004-000000000001'; // NEW_LEAD, no unit
const ENQ_LATE = 'f1000000-0000-0000-0004-000000000002'; // already APPLICATION_RECEIVED

const ctx = (id: string): RLSContext => ({ userId: id, tenantId: '', isOwner: false, ownerId: id });

describe_('off-platform intake — jag_properties (STD-03)', () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = new Pool({ connectionString: DB_URL });
    const c = await pool.connect();
    try {
      await withOwnerRLS(c, ctx(OWNER), async cl => {
        await cl.query(
          `INSERT INTO prop_properties (id, owner_id, name, property_code, property_type, address_line1)
           VALUES ($1, $2, 'Test Terrace', 'TEST-F1', 'RESIDENTIAL', '4 Test Terrace')
           ON CONFLICT (id) DO NOTHING`, [PROP, OWNER]);
        await cl.query(
          `INSERT INTO prop_units (id, owner_id, property_id, unit_number) VALUES ($1, $2, $3, 'T1')
           ON CONFLICT (id) DO NOTHING`, [UNIT, OWNER, PROP]);
        await cl.query(
          `INSERT INTO prop_enquiries (id, owner_id, prospect_name, prospect_phone, channel, stage) VALUES
             ($1, $3, 'Phone Prospect', '18685550101', 'PHONE', 'NEW_LEAD'),
             ($2, $3, 'Late Prospect',  '18685550000', 'PHONE', 'APPLICATION_RECEIVED')
           ON CONFLICT (id) DO NOTHING`, [ENQ, ENQ_LATE, OWNER]);
      });
    } finally { c.release(); }
  });

  afterAll(async () => {
    const c = await pool.connect();
    try {
      await withOwnerRLS(c, ctx(OWNER), async cl => {
        await cl.query(`DELETE FROM prop_applications WHERE owner_id = $1`, [OWNER]);
        await cl.query(`DELETE FROM prop_viewings WHERE owner_id = $1`, [OWNER]);
        await cl.query(`DELETE FROM prop_enquiries WHERE owner_id = $1`, [OWNER]);
        await cl.query(`DELETE FROM prop_units WHERE id = $1`, [UNIT]);
        await cl.query(`DELETE FROM prop_properties WHERE id = $1`, [PROP]);
      });
    } finally { c.release(); await pool.end(); }
  });

  it('rejects a viewing for an enquiry with no unit when none is given', async () => {
    const c = await pool.connect();
    try {
      await expect(withOwnerRLS(c, ctx(OWNER), cl =>
        logViewingTx(cl, OWNER, { enquiry_id: ENQ, scheduled_at: '2026-11-17T13:00:00-04:00' }),
      )).rejects.toMatchObject({ status: 422 });
    } finally { c.release(); }
  });

  it('logs a COMPLETED viewing that no automated job will ever message about', async () => {
    const c = await pool.connect();
    try {
      const v = await withOwnerRLS(c, ctx(OWNER), cl =>
        logViewingTx(cl, OWNER, { enquiry_id: ENQ, unit_id: UNIT, scheduled_at: '2026-11-17T13:00:00-04:00' }));
      expect(v.status).toBe('COMPLETED');
      for (const col of ['confirmation_sent_at', 'reminder_24h_sent_at', 'reminder_1h_sent_at', 'post_viewing_app_link_sent_at']) {
        expect(v[col]).not.toBeNull();
      }
      await withOwnerRLS(c, ctx(OWNER), async cl => {
        // Exactly the send-post-viewing-links selector: must not match.
        const { rows } = await cl.query(
          `SELECT v.id FROM prop_viewings v JOIN prop_enquiries e ON e.id = v.enquiry_id
            WHERE v.owner_id = $1 AND v.status = 'COMPLETED'
              AND v.post_viewing_app_link_sent_at IS NULL AND e.stage = 'VIEWED'`, [OWNER]);
        expect(rows).toHaveLength(0);
        const { rows: [e] } = await cl.query(`SELECT stage, unit_id FROM prop_enquiries WHERE id = $1`, [ENQ]);
        expect(e.stage).toBe('VIEWED');
        expect(e.unit_id).toBe(UNIT); // filled from the viewing
      });
    } finally { c.release(); }
  });

  it('never moves an enquiry backwards', async () => {
    const c = await pool.connect();
    try {
      await withOwnerRLS(c, ctx(OWNER), async cl => {
        await logViewingTx(cl, OWNER, { enquiry_id: ENQ_LATE, unit_id: UNIT, scheduled_at: '2026-11-17T13:00:00-04:00' });
        const { rows: [e] } = await cl.query(`SELECT stage FROM prop_enquiries WHERE id = $1`, [ENQ_LATE]);
        expect(e.stage).toBe('APPLICATION_RECEIVED');
      });
    } finally { c.release(); }
  });

  it('creates a full application and advances the enquiry', async () => {
    const c = await pool.connect();
    try {
      const app = await withOwnerRLS(c, ctx(OWNER), cl => createApplicationTx(cl, OWNER, {
        unit_id: UNIT, enquiry_id: ENQ, full_name: 'Phone Prospect', phone: '18685550101',
        permanent_address: '#9B Test Drive', occupation: 'Truck driver', occupants_count: 1,
        occupants_detail: 'Applicant only', employment_type: 'SELF_EMPLOYED',
        reference_1_name: 'Ref One', reference_1_phone: '7990000',
      }));
      expect(app.status).toBe('PENDING');
      expect(app.permanent_address).toBe('#9B Test Drive');
      expect(app.occupation).toBe('Truck driver');
      expect(app.occupants_count).toBe(1);
      await withOwnerRLS(c, ctx(OWNER), async cl => {
        const { rows: [e] } = await cl.query(`SELECT stage, application_submitted_at FROM prop_enquiries WHERE id = $1`, [ENQ]);
        expect(e.stage).toBe('APPLICATION_RECEIVED');
        expect(e.application_submitted_at).not.toBeNull();
      });
    } finally { c.release(); }
  });

  it("cannot attach to another owner's enquiry", async () => {
    const c = await pool.connect();
    try {
      await expect(withOwnerRLS(c, ctx(STRANGER), cl =>
        logViewingTx(cl, STRANGER, { enquiry_id: ENQ, unit_id: UNIT, scheduled_at: '2026-11-17T13:00:00-04:00' }),
      )).rejects.toMatchObject({ status: 404 });
      await expect(withOwnerRLS(c, ctx(STRANGER), cl =>
        createApplicationTx(cl, STRANGER, { unit_id: UNIT, enquiry_id: ENQ, full_name: 'X' }),
      )).rejects.toMatchObject({ status: 404 });
    } finally { c.release(); }
  });
});
