import type { PoolClient } from 'pg';

// Bank rules — "always file MASSY as Groceries" (jag_family migration 040).
//
// A rule is a case-insensitive "contains" match against a transaction's
// merchant name + description, optionally limited to one account and to money
// in (CREDIT, amount > 0) or out (DEBIT, amount < 0). When several rules match,
// the lowest `priority` wins, then the longest (most specific) pattern, then
// the oldest rule — deterministic, so re-running never flips a category.
//
// Rules ONLY touch UNCLASSIFIED / NULL-category rows. A category set by hand,
// or by an earlier rule, is never overwritten — re-applying is always safe.
//
// Matching is done in TypeScript (not SQL LIKE) so it is unit-testable without
// a database and so `%` / `_` in a pattern are literal characters.

export const TXN_RULE_CATEGORIES = [
  'SALARY', 'DIVIDEND', 'RENTAL_INCOME', 'INTEREST_INCOME', 'TRANSFER_IN',
  'OPERATING_EXPENSE', 'PAYROLL', 'TAX_PAYMENT', 'LOAN_REPAYMENT',
  'INVESTMENT_PURCHASE', 'INVESTMENT_SALE', 'TRANSFER_OUT',
  'PERSONAL_EXPENSE', 'UTILITIES', 'INSURANCE', 'ENTERTAINMENT',
  'TRAVEL', 'MEDICAL', 'EDUCATION', 'CHARITY',
  'GROCERIES', 'FUEL', 'DINING', 'HARDWARE', 'LOAN_PAYMENT', // jag_family 014
] as const;

export type RuleDirection = 'ANY' | 'DEBIT' | 'CREDIT';

export interface BankRule {
  id: string;
  pattern: string;
  direction: RuleDirection;
  account_id: string | null;
  category: string;
  set_merchant_name: string | null;
  priority: number;
  created_at?: string | Date;
}

export interface TxnForMatch {
  account_id: string;
  amount: number | string;          // PG numeric arrives as a string
  description: string | null;
  merchant_name: string | null;
}

export function normaliseText(s: string | null | undefined): string {
  return (s ?? '').toUpperCase().replace(/\s+/g, ' ').trim();
}

export function ruleMatches(rule: BankRule, tx: TxnForMatch): boolean {
  const needle = normaliseText(rule.pattern);
  if (needle.length < 2) return false;
  if (rule.account_id && rule.account_id !== tx.account_id) return false;
  const amount = parseFloat(String(tx.amount ?? 0));
  if (rule.direction === 'DEBIT' && !(amount < 0)) return false;
  if (rule.direction === 'CREDIT' && !(amount > 0)) return false;
  const haystack = `${normaliseText(tx.merchant_name)} ${normaliseText(tx.description)}`;
  return haystack.includes(needle);
}

/** Order rules best-first: priority asc, then longer pattern, then older. */
export function sortRules<T extends BankRule>(rules: T[]): T[] {
  return [...rules].sort((a, b) =>
    a.priority - b.priority
    || normaliseText(b.pattern).length - normaliseText(a.pattern).length
    || String(a.created_at ?? '').localeCompare(String(b.created_at ?? ''))
    || a.id.localeCompare(b.id));
}

export function pickRule<T extends BankRule>(sortedRules: T[], tx: TxnForMatch): T | null {
  for (const r of sortedRules) if (ruleMatches(r, tx)) return r;
  return null;
}

/**
 * Categorise UNCLASSIFIED transactions using the owner's active rules.
 *
 * MUST be called on a client that is already inside an owner RLS transaction
 * (withOwnerRLS, or BEGIN + set_config('app.current_owner_id', …, true)) —
 * on a bare connection RLS hides every row and this silently does nothing.
 *
 * @param transactionIds limit to these rows (e.g. a just-imported batch); omit for all
 * @param ruleId         only apply this one rule (e.g. right after it is created)
 */
export async function applyBankRules(
  client: PoolClient,
  opts: { transactionIds?: string[]; ruleId?: string } = {},
): Promise<{ applied: number; byRule: Record<string, number> }> {
  if (opts.transactionIds && opts.transactionIds.length === 0) return { applied: 0, byRule: {} };

  const { rows: ruleRows } = await client.query<BankRule>(
    `SELECT id, pattern, direction, account_id, category, set_merchant_name, priority, created_at
       FROM fin_bank_rules
      WHERE is_active = true ${opts.ruleId ? 'AND id = $1' : ''}`,
    opts.ruleId ? [opts.ruleId] : [],
  );
  if (ruleRows.length === 0) return { applied: 0, byRule: {} };
  const rules = sortRules(ruleRows);

  const { rows: txns } = await client.query<TxnForMatch & { id: string }>(
    `SELECT id, account_id, amount, description, merchant_name
       FROM fin_transactions
      WHERE (category IS NULL OR category = 'UNCLASSIFIED')
        ${opts.transactionIds ? 'AND id = ANY($1::uuid[])' : ''}
      ORDER BY transaction_date DESC
      LIMIT 10000`,
    opts.transactionIds ? [opts.transactionIds] : [],
  );

  const ids: string[] = [];
  const cats: string[] = [];
  const ruleIds: string[] = [];
  const merchants: (string | null)[] = [];
  const byRule: Record<string, number> = {};
  for (const tx of txns) {
    const r = pickRule(rules, tx);
    if (!r) continue;
    ids.push(tx.id);
    cats.push(r.category);
    ruleIds.push(r.id);
    merchants.push(r.set_merchant_name);
    byRule[r.id] = (byRule[r.id] ?? 0) + 1;
  }
  if (ids.length === 0) return { applied: 0, byRule };

  // Re-check the UNCLASSIFIED guard in the UPDATE itself, so a row categorised
  // by hand between the SELECT and here is left alone.
  const upd = await client.query(
    `UPDATE fin_transactions t
        SET category          = m.category,
            merchant_name     = COALESCE(m.merchant, t.merchant_name),
            bank_rule_id      = m.rule_id,
            is_pending_review = false,
            updated_at        = now()
       FROM unnest($1::uuid[], $2::text[], $3::uuid[], $4::text[]) AS m(id, category, rule_id, merchant)
      WHERE t.id = m.id
        AND (t.category IS NULL OR t.category = 'UNCLASSIFIED')
      RETURNING t.id`,
    [ids, cats, ruleIds, merchants],
  );
  const updatedIds = upd.rows.map((r: { id: string }) => r.id);

  if (updatedIds.length > 0) {
    await client.query(
      `UPDATE fin_pending_review_queue q
          SET resolved_at = now(),
              reviewer_notes = COALESCE(q.reviewer_notes, 'Auto-categorised by bank rule')
        WHERE q.transaction_id = ANY($1::uuid[]) AND q.resolved_at IS NULL`,
      [updatedIds],
    );
    const updatedSet = new Set(updatedIds);
    const counts: Record<string, number> = {};
    ids.forEach((id, i) => { if (updatedSet.has(id)) counts[ruleIds[i]] = (counts[ruleIds[i]] ?? 0) + 1; });
    await client.query(
      `UPDATE fin_bank_rules r
          SET times_applied = r.times_applied + c.n, last_applied_at = now()
         FROM unnest($1::uuid[], $2::int[]) AS c(id, n)
        WHERE r.id = c.id`,
      [Object.keys(counts), Object.values(counts)],
    );
    return { applied: updatedIds.length, byRule: counts };
  }
  return { applied: 0, byRule: {} };
}
