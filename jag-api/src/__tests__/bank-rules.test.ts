/**
 * STD-03 — bank rules (jag_family migration 040, lib/bank-rules.ts).
 *
 * Part 1 — UNIT tests for the matcher. Always run, no database needed.
 * Part 2 — INTEGRATION tests: fin_bank_rules owner isolation (RLS) and
 *          applyBankRules() touching only UNCLASSIFIED rows. Skipped unless
 *          DATABASE_URL_FAMILY is set.
 *
 * To run the integration part:
 *   DATABASE_URL_FAMILY=postgresql://jag_app:pw@localhost:5432/jag_family npm test -- bank-rules
 *
 * Data isolation: fixed UUIDs in the 'b4000000-*' range, deleted in afterAll.
 * NEVER run against a production database.
 */

import { Pool } from 'pg';
import { withOwnerRLS, type RLSContext } from '../middleware/rls';
import { ruleMatches, pickRule, sortRules, applyBankRules, type BankRule } from '../lib/bank-rules';

// ── Part 1: matcher ──────────────────────────────────────────────────────────

const rule = (over: Partial<BankRule>): BankRule => ({
  id: 'r', pattern: 'MASSY', direction: 'ANY', account_id: null,
  category: 'PERSONAL_EXPENSE', set_merchant_name: null, priority: 100, ...over,
});
const tx = (over: Partial<{ account_id: string; amount: number | string; description: string; merchant_name: string | null }>) => ({
  account_id: 'acct-1', amount: -100, description: 'POS PURCHASE', merchant_name: null, ...over,
});

describe('bank rules — matcher', () => {
  it('matches case-insensitively on description', () => {
    expect(ruleMatches(rule({ pattern: 'massy' }), tx({ description: 'POS MASSY STORES MARAVAL' }))).toBe(true);
  });

  it('matches on merchant name too', () => {
    expect(ruleMatches(rule({ pattern: 'Unipet' }), tx({ merchant_name: 'UNIPET CHAGUANAS' }))).toBe(true);
  });

  it('collapses whitespace in both pattern and text', () => {
    expect(ruleMatches(rule({ pattern: 'massy  stores' }), tx({ description: 'POS  MASSY   STORES' }))).toBe(true);
  });

  it('does not match when the text is absent', () => {
    expect(ruleMatches(rule({ pattern: 'PRICESMART' }), tx({ description: 'POS MASSY STORES' }))).toBe(false);
  });

  it('treats % and _ as literal characters, not wildcards', () => {
    expect(ruleMatches(rule({ pattern: 'A%B' }), tx({ description: 'AXXB' }))).toBe(false);
    expect(ruleMatches(rule({ pattern: 'A%B' }), tx({ description: 'REF A%B' }))).toBe(true);
  });

  it('DEBIT rules only match money out, CREDIT only money in', () => {
    expect(ruleMatches(rule({ direction: 'DEBIT' }), tx({ description: 'MASSY', amount: -5 }))).toBe(true);
    expect(ruleMatches(rule({ direction: 'DEBIT' }), tx({ description: 'MASSY', amount: 5 }))).toBe(false);
    expect(ruleMatches(rule({ direction: 'CREDIT' }), tx({ description: 'MASSY', amount: '250.00' }))).toBe(true);
    expect(ruleMatches(rule({ direction: 'CREDIT' }), tx({ description: 'MASSY', amount: '-250.00' }))).toBe(false);
  });

  it('account-limited rules ignore other accounts', () => {
    expect(ruleMatches(rule({ account_id: 'acct-2' }), tx({ description: 'MASSY' }))).toBe(false);
    expect(ruleMatches(rule({ account_id: 'acct-1' }), tx({ description: 'MASSY' }))).toBe(true);
  });

  it('refuses patterns shorter than 2 characters (would match nearly everything)', () => {
    expect(ruleMatches(rule({ pattern: ' a ' }), tx({ description: 'A A A' }))).toBe(false);
  });

  it('picks the lowest priority, then the longest pattern', () => {
    const rules = sortRules([
      rule({ id: 'generic', pattern: 'MASSY', category: 'PERSONAL_EXPENSE' }),
      rule({ id: 'specific', pattern: 'MASSY STORES', category: 'OPERATING_EXPENSE' }),
      rule({ id: 'urgent', pattern: 'STORES', priority: 1, category: 'UTILITIES' }),
    ]);
    expect(pickRule(rules, tx({ description: 'POS MASSY STORES' }))?.id).toBe('urgent');
    expect(pickRule(rules.filter(r => r.id !== 'urgent'), tx({ description: 'POS MASSY STORES' }))?.id).toBe('specific');
    expect(pickRule(rules, tx({ description: 'MASSY FINANCE' }))?.id).toBe('generic');
  });
});

// ── Part 2: database ─────────────────────────────────────────────────────────

const DB_URL = process.env.DATABASE_URL_FAMILY;
const describeDb = DB_URL ? describe : describe.skip;

const B = {
  ownerA:   'b4000000-0000-0000-0002-000000000001',
  ownerB:   'b4000000-0000-0000-0002-000000000002',
  entity:   'b4000000-0000-0000-0001-000000000001',
  accountA: 'b4000000-0000-0000-0003-000000000001',
  ruleA:    'b4000000-0000-0000-0004-000000000001',
  ruleB:    'b4000000-0000-0000-0004-000000000002',
  txUncl:   'b4000000-0000-0000-0005-000000000001', // UNCLASSIFIED, matches → categorised
  txHand:   'b4000000-0000-0000-0005-000000000002', // categorised by hand, matches → untouched
  txOther:  'b4000000-0000-0000-0005-000000000003', // UNCLASSIFIED, no match → untouched
} as const;

const ctx = (owner: string): RLSContext => ({ userId: owner, tenantId: '', isOwner: false, ownerId: owner });

describeDb('bank rules — RLS isolation + apply (STD-03, jag_family 040)', () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = new Pool({ connectionString: DB_URL });
    const c = await pool.connect();
    try {
      await withOwnerRLS(c, ctx(B.ownerA), async q => {
        await q.query(`INSERT INTO fin_accounts (id, owner_id, owner_entity_id, account_name, institution_name, account_type, currency)
                       VALUES ($1,$2,$3,'Rules Test Account','Test Bank','CHEQUING','TTD') ON CONFLICT (id) DO NOTHING`,
          [B.accountA, B.ownerA, B.entity]);
        await q.query(`INSERT INTO fin_bank_rules (id, owner_id, pattern, direction, category, set_merchant_name)
                       VALUES ($1,$2,'massy','DEBIT','PERSONAL_EXPENSE','Massy Stores') ON CONFLICT (id) DO NOTHING`,
          [B.ruleA, B.ownerA]);
        await q.query(`INSERT INTO fin_transactions (id, owner_id, account_id, transaction_date, amount, description, category, idempotency_key)
                       VALUES ($1,$4,$5,CURRENT_DATE,-120.50,'POS MASSY STORES MARAVAL','UNCLASSIFIED','bank-rules-test-1'),
                              ($2,$4,$5,CURRENT_DATE,-80.00,'POS MASSY STORES WESTMALL','MEDICAL','bank-rules-test-2'),
                              ($3,$4,$5,CURRENT_DATE,-45.00,'POS PRICESMART','UNCLASSIFIED','bank-rules-test-3')
                       ON CONFLICT (id) DO NOTHING`,
          [B.txUncl, B.txHand, B.txOther, B.ownerA, B.accountA]);
      });
      await withOwnerRLS(c, ctx(B.ownerB), q =>
        q.query(`INSERT INTO fin_bank_rules (id, owner_id, pattern, category) VALUES ($1,$2,'secret','MEDICAL') ON CONFLICT (id) DO NOTHING`,
          [B.ruleB, B.ownerB]));
    } finally { c.release(); }
  });

  afterAll(async () => {
    if (!pool) return;
    const c = await pool.connect();
    try {
      await withOwnerRLS(c, ctx(B.ownerA), async q => {
        await q.query(`DELETE FROM fin_transactions WHERE id = ANY($1::uuid[])`, [[B.txUncl, B.txHand, B.txOther]]);
        await q.query(`DELETE FROM fin_bank_rules WHERE id = $1`, [B.ruleA]);
        await q.query(`DELETE FROM fin_accounts WHERE id = $1`, [B.accountA]);
      });
      await withOwnerRLS(c, ctx(B.ownerB), q => q.query(`DELETE FROM fin_bank_rules WHERE id = $1`, [B.ruleB]));
    } finally { c.release(); }
    await pool.end();
  });

  it('owner A sees only their own rules', async () => {
    const c = await pool.connect();
    try {
      const { rows } = await withOwnerRLS(c, ctx(B.ownerA), q =>
        q.query('SELECT id FROM fin_bank_rules WHERE id = ANY($1::uuid[])', [[B.ruleA, B.ruleB]]));
      expect(rows.map(r => r.id)).toEqual([B.ruleA]);
    } finally { c.release(); }
  });

  it('fail-closed: no owner context returns 0 rules', async () => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const { rows } = await c.query('SELECT id FROM fin_bank_rules WHERE id = ANY($1::uuid[])', [[B.ruleA, B.ruleB]]);
      await c.query('COMMIT');
      expect(rows).toHaveLength(0);
    } finally { c.release(); }
  });

  it('cross-owner INSERT is rejected by WITH CHECK', async () => {
    const c = await pool.connect();
    try {
      await expect(withOwnerRLS(c, ctx(B.ownerA), q =>
        q.query(`INSERT INTO fin_bank_rules (owner_id, pattern, category) VALUES ($1,'attack','MEDICAL')`, [B.ownerB]),
      )).rejects.toThrow(/row.level security/i);
    } finally { c.release(); }
  });

  it("owner B's rules never categorise owner A's transactions", async () => {
    const c = await pool.connect();
    try {
      const res = await withOwnerRLS(c, ctx(B.ownerB), q => applyBankRules(q, { transactionIds: [B.txUncl] }));
      expect(res.applied).toBe(0);
    } finally { c.release(); }
  });

  it('categorises UNCLASSIFIED matches only, never a hand-set category', async () => {
    const c = await pool.connect();
    try {
      const res = await withOwnerRLS(c, ctx(B.ownerA), q =>
        applyBankRules(q, { transactionIds: [B.txUncl, B.txHand, B.txOther] }));
      expect(res.applied).toBe(1);
      const { rows } = await withOwnerRLS(c, ctx(B.ownerA), q =>
        q.query('SELECT id, category, merchant_name, bank_rule_id FROM fin_transactions WHERE id = ANY($1::uuid[]) ORDER BY id',
          [[B.txUncl, B.txHand, B.txOther]]));
      const byId = Object.fromEntries(rows.map(r => [r.id, r]));
      expect(byId[B.txUncl]).toMatchObject({ category: 'PERSONAL_EXPENSE', merchant_name: 'Massy Stores', bank_rule_id: B.ruleA });
      expect(byId[B.txHand]).toMatchObject({ category: 'MEDICAL', bank_rule_id: null });
      expect(byId[B.txOther]).toMatchObject({ category: 'UNCLASSIFIED', bank_rule_id: null });
    } finally { c.release(); }
  });

  it('re-applying is a no-op', async () => {
    const c = await pool.connect();
    try {
      const res = await withOwnerRLS(c, ctx(B.ownerA), q => applyBankRules(q, { transactionIds: [B.txUncl] }));
      expect(res.applied).toBe(0);
    } finally { c.release(); }
  });
});
