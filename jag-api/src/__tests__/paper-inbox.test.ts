/**
 * STD-03 — Paper Inbox (jag_family migration 041, lib/paper-inbox.ts, routes/finance/paper-inbox.ts).
 *
 * Part 1 — UNIT tests for the pure helpers. Always run, no database needed.
 * Part 2 — INTEGRATION tests: fin_paper_inbox owner isolation (RLS) and the
 *          one-row-per-scan rule. Skipped unless DATABASE_URL_FAMILY is set.
 *
 * To run the integration part (after applying 041 to a NON-production database):
 *   DATABASE_URL_FAMILY=postgresql://jag_app:pw@localhost:5432/jag_family npm test -- paper-inbox
 *
 * Data isolation: fixed UUIDs in the 'b5000000-*' range, deleted in afterAll.
 * NEVER run against a production database.
 */

import { Pool } from 'pg';
import { withOwnerRLS, type RLSContext } from '../middleware/rls';
import { readStatusOf, archiveFileName, inboxColumns, canDelete, canReopen } from '../lib/paper-inbox';
import type { ReceiptExtract } from '../lib/receipt-ocr';

// ── Part 1: helpers ──────────────────────────────────────────────────────────

const extract = (over: Partial<ReceiptExtract>): ReceiptExtract => ({
  looksLikeReceipt: true, vendor: 'Massy Stores', total: 1250, currency: 'TTD', date: '2026-11-14',
  summary: 'Groceries', category: 'GROCERIES', paymentHint: 'CARD', fuelLitres: null, confidence: 'HIGH',
  ...over,
});

describe('paper inbox — read status', () => {
  it('FAILED when the reader returned nothing', () => {
    expect(readStatusOf(null)).toBe('FAILED');
  });
  it('READ when total and date are there and confidence is not LOW', () => {
    expect(readStatusOf(extract({}))).toBe('READ');
    expect(readStatusOf(extract({ confidence: 'MEDIUM' }))).toBe('READ');
  });
  it('UNCLEAR when low confidence, missing total/date, or not a receipt', () => {
    expect(readStatusOf(extract({ confidence: 'LOW' }))).toBe('UNCLEAR');
    expect(readStatusOf(extract({ total: null }))).toBe('UNCLEAR');
    expect(readStatusOf(extract({ date: null }))).toBe('UNCLEAR');
    expect(readStatusOf(extract({ looksLikeReceipt: false }))).toBe('UNCLEAR');
  });
});

describe('paper inbox — archive file name', () => {
  it('builds date_vendor_amount with the original extension', () => {
    expect(archiveFileName({ date: '2026-11-14', vendor: 'Massy Stores', total: 1250, currency: 'TTD' }, 'IMG_2231.JPG'))
      .toBe('2026-11-14_Massy-Stores_1250.00.jpg');
  });
  it('adds the currency only when it is not TTD', () => {
    expect(archiveFileName({ date: '2026-01-02', vendor: 'Amazon', total: 19.9, currency: 'USD' }, 'scan.pdf'))
      .toBe('2026-01-02_Amazon_USD19.90.pdf');
  });
  it('strips characters Windows will not allow and caps the vendor length', () => {
    const name = archiveFileName({ date: '2026-03-04', vendor: 'T&TEC: "Bill"/<March>?*|', total: 412.5, currency: 'TTD' }, 'a.png');
    expect(name).toBe('2026-03-04_T-TEC-Bill-March_412.50.png');
    expect(name).not.toMatch(/[<>:"/\\|?*]/);
    const long = archiveFileName({ date: '2026-03-04', vendor: 'X'.repeat(200), total: 1, currency: 'TTD' }, 'a.png');
    expect(long.length).toBeLessThan(80);
  });
  it('falls back to "undated"/"unknown" and keeps the original stem when nothing was read', () => {
    expect(archiveFileName({ date: null, vendor: null, total: null, currency: null }, 'IMG_9.jpeg'))
      .toBe('undated_unknown_IMG-9.jpeg');
  });
  it('defaults the extension when the original had none', () => {
    expect(archiveFileName({ date: '2026-03-04', vendor: 'WASA', total: 90, currency: 'TTD' }, 'noext'))
      .toBe('2026-03-04_WASA_90.00.bin');
  });
});

describe('paper inbox — columns from an extract', () => {
  it('copies the read fields and nulls everything on a failed read', () => {
    expect(inboxColumns(extract({ fuelLitres: 40 }))).toEqual({
      read_status: 'READ', vendor: 'Massy Stores', total: 1250, currency: 'TTD', doc_date: '2026-11-14',
      summary: 'Groceries', category: 'GROCERIES', payment_hint: 'CARD', fuel_litres: 40, confidence: 'HIGH',
    });
    expect(inboxColumns(null)).toEqual({
      read_status: 'FAILED', vendor: null, total: null, currency: null, doc_date: null,
      summary: null, category: null, payment_hint: null, fuel_litres: null, confidence: null,
    });
  });
});

describe('paper inbox — state rules', () => {
  it('a filed paper whose expense still exists cannot be deleted or reopened', () => {
    expect(canDelete({ status: 'FILED', expense_id: 'e1' })).toBe(false);
    expect(canReopen({ status: 'FILED', expense_id: 'e1' })).toBe(false);
  });
  it('a filed paper whose expense was deleted can be reopened or deleted', () => {
    expect(canDelete({ status: 'FILED', expense_id: null })).toBe(true);
    expect(canReopen({ status: 'FILED', expense_id: null })).toBe(true);
  });
  it('NEW and ARCHIVED papers can always be deleted; ARCHIVED can be reopened', () => {
    expect(canDelete({ status: 'NEW', expense_id: null })).toBe(true);
    expect(canDelete({ status: 'ARCHIVED', expense_id: null })).toBe(true);
    expect(canReopen({ status: 'ARCHIVED', expense_id: null })).toBe(true);
  });
});

// ── Part 2: database ─────────────────────────────────────────────────────────

const DB_URL = process.env.DATABASE_URL_FAMILY;
const describeDb = DB_URL ? describe : describe.skip;

const P = {
  ownerA: 'b5000000-0000-0000-0002-000000000001',
  ownerB: 'b5000000-0000-0000-0002-000000000002',
  itemA:  'b5000000-0000-0000-0006-000000000001',
  itemB:  'b5000000-0000-0000-0006-000000000002',
} as const;
const SHA = 'a'.repeat(64);

const ctx = (owner: string): RLSContext => ({ userId: owner, tenantId: '', isOwner: false, ownerId: owner });

const insertSql = `INSERT INTO fin_paper_inbox
  (id, owner_id, original_filename, storage_bucket, storage_path, mime_type, size_bytes, file_sha256, read_status)
  VALUES ($1,$2,'scan.jpg','jag-receipts','owners/x/paper-inbox/y/scan.jpg','image/jpeg',1000,$3,'READ')`;

describeDb('paper inbox — RLS isolation + one row per scan (STD-03, jag_family 041)', () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = new Pool({ connectionString: DB_URL });
    const c = await pool.connect();
    try {
      await withOwnerRLS(c, ctx(P.ownerA), q => q.query(insertSql + ' ON CONFLICT (id) DO NOTHING', [P.itemA, P.ownerA, SHA]));
      // Same file hash, different owner — must be allowed (uniqueness is per owner).
      await withOwnerRLS(c, ctx(P.ownerB), q => q.query(insertSql + ' ON CONFLICT (id) DO NOTHING', [P.itemB, P.ownerB, SHA]));
    } finally { c.release(); }
  });

  afterAll(async () => {
    if (!pool) return;
    const c = await pool.connect();
    try {
      await withOwnerRLS(c, ctx(P.ownerA), q => q.query('DELETE FROM fin_paper_inbox WHERE owner_id = $1', [P.ownerA]));
      await withOwnerRLS(c, ctx(P.ownerB), q => q.query('DELETE FROM fin_paper_inbox WHERE owner_id = $1', [P.ownerB]));
    } finally { c.release(); }
    await pool.end();
  });

  it('owner A sees only their own papers', async () => {
    const c = await pool.connect();
    try {
      const { rows } = await withOwnerRLS(c, ctx(P.ownerA), q =>
        q.query('SELECT id FROM fin_paper_inbox WHERE id = ANY($1::uuid[])', [[P.itemA, P.itemB]]));
      expect(rows.map(r => r.id)).toEqual([P.itemA]);
    } finally { c.release(); }
  });

  it('fail-closed: no owner context returns 0 papers', async () => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const { rows } = await c.query('SELECT id FROM fin_paper_inbox WHERE id = ANY($1::uuid[])', [[P.itemA, P.itemB]]);
      await c.query('COMMIT');
      expect(rows).toHaveLength(0);
    } finally { c.release(); }
  });

  it('cross-owner INSERT is rejected by WITH CHECK', async () => {
    const c = await pool.connect();
    try {
      await expect(withOwnerRLS(c, ctx(P.ownerA), q =>
        q.query(insertSql, ['b5000000-0000-0000-0006-000000000009', P.ownerB, 'b'.repeat(64)]),
      )).rejects.toThrow(/row.level security/i);
    } finally { c.release(); }
  });

  it('the same scan cannot be queued twice for one owner', async () => {
    const c = await pool.connect();
    try {
      await expect(withOwnerRLS(c, ctx(P.ownerA), q =>
        q.query(insertSql, ['b5000000-0000-0000-0006-000000000003', P.ownerA, SHA]),
      )).rejects.toThrow(/fin_paper_inbox_owner_sha_uniq/);
    } finally { c.release(); }
  });

  it("owner B cannot update owner A's paper", async () => {
    const c = await pool.connect();
    try {
      const res = await withOwnerRLS(c, ctx(P.ownerB), q =>
        q.query(`UPDATE fin_paper_inbox SET status = 'ARCHIVED' WHERE id = $1`, [P.itemA]));
      expect(res.rowCount).toBe(0);
    } finally { c.release(); }
  });
});
