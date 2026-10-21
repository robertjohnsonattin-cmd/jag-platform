// Bank Rules — auto-categorise imported bank transactions (jag_family 040)
//
// GET    /api/v1/finance/bank-rules            list rules (active + inactive)
// POST   /api/v1/finance/bank-rules            create; { apply_existing: true } also categorises
//                                              matching UNCLASSIFIED rows already in the books
// PATCH  /api/v1/finance/bank-rules/:id        edit / pause (is_active)
// DELETE /api/v1/finance/bank-rules/:id        delete — categories it already set stay as they are
// POST   /api/v1/finance/bank-rules/preview    how many UNCLASSIFIED rows a draft rule would catch
// POST   /api/v1/finance/bank-rules/apply      run every active rule over all UNCLASSIFIED rows
//
// Matching logic and the never-overwrite-a-real-category guarantee live in
// lib/bank-rules.ts; imports call applyBankRules() right after inserting.

import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { withOwnerRLS } from '../../middleware/rls';
import { familyPool } from '../../db/index';
import { logger } from '../../lib/logger';
import { ok, err } from '../../lib/response';
import { TXN_RULE_CATEGORIES, applyBankRules, ruleMatches, type BankRule, type TxnForMatch } from '../../lib/bank-rules';

export const bankRulesRouter = Router();

const UUIDParam = z.object({ id: z.string().uuid() });

const RuleFields = {
  pattern:           z.string().trim().min(2).max(100),
  direction:         z.enum(['ANY', 'DEBIT', 'CREDIT']),
  account_id:        z.string().uuid().nullable(),
  category:          z.enum(TXN_RULE_CATEGORIES),
  set_merchant_name: z.string().trim().max(200).nullable(),
  priority:          z.number().int().min(1).max(1000),
};

const CreateRuleSchema = z.object({
  pattern:           RuleFields.pattern,
  direction:         RuleFields.direction.default('ANY'),
  account_id:        RuleFields.account_id.optional(),
  category:          RuleFields.category,
  set_merchant_name: RuleFields.set_merchant_name.optional(),
  priority:          RuleFields.priority.default(100),
  apply_existing:    z.boolean().default(true),
}).strict();

const UpdateRuleSchema = z.object({
  pattern:           RuleFields.pattern.optional(),
  direction:         RuleFields.direction.optional(),
  account_id:        RuleFields.account_id.optional(),
  category:          RuleFields.category.optional(),
  set_merchant_name: RuleFields.set_merchant_name.optional(),
  priority:          RuleFields.priority.optional(),
  is_active:         z.boolean().optional(),
}).strict().refine(d => Object.keys(d).length > 0, { message: 'At least one field required.' });

const PreviewSchema = z.object({
  pattern:    RuleFields.pattern,
  direction:  RuleFields.direction.default('ANY'),
  account_id: RuleFields.account_id.optional(),
}).strict();

// ── GET /bank-rules ───────────────────────────────────────────────────────────

bankRulesRouter.get('/', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const client = await familyPool.connect();
    try {
      const rows = await withOwnerRLS(client, req.rlsCtx, c =>
        c.query(
          `SELECT r.*, a.account_name
             FROM fin_bank_rules r
             LEFT JOIN fin_accounts a ON a.id = r.account_id
            ORDER BY r.is_active DESC, r.priority, r.pattern`,
        ).then(x => x.rows),
      );
      ok(res, rows);
    } finally { client.release(); }
  } catch (e) { next(e); }
});

// ── POST /bank-rules/preview ──────────────────────────────────────────────────
// Declared before /:id routes. Read-only.

bankRulesRouter.post('/preview', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const parsed = PreviewSchema.safeParse(req.body);
    if (!parsed.success) { err(res, 422, 'VALIDATION_ERROR', 'pattern (2+ characters) is required.'); return; }
    const b = parsed.data;
    const draft: BankRule = {
      id: 'draft', pattern: b.pattern, direction: b.direction, account_id: b.account_id ?? null,
      category: 'UNCLASSIFIED', set_merchant_name: null, priority: 0,
    };
    const client = await familyPool.connect();
    try {
      const rows = await withOwnerRLS(client, req.rlsCtx, c =>
        c.query<TxnForMatch & { id: string; transaction_date: string }>(
          `SELECT id, account_id, amount, description, merchant_name, transaction_date
             FROM fin_transactions
            WHERE category IS NULL OR category = 'UNCLASSIFIED'
            ORDER BY transaction_date DESC
            LIMIT 10000`,
        ).then(x => x.rows),
      );
      const hits = rows.filter(t => ruleMatches(draft, t));
      ok(res, { count: hits.length, samples: hits.slice(0, 5) });
    } finally { client.release(); }
  } catch (e) { next(e); }
});

// ── POST /bank-rules/apply ────────────────────────────────────────────────────

bankRulesRouter.post('/apply', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const client = await familyPool.connect();
    try {
      const result = await withOwnerRLS(client, req.rlsCtx, c => applyBankRules(c));
      logger.info({ entity: 'BANK_RULE', action: 'APPLIED_ALL', user_id: req.rlsCtx.ownerId, applied: result.applied });
      ok(res, result);
    } finally { client.release(); }
  } catch (e) { next(e); }
});

// ── POST /bank-rules ──────────────────────────────────────────────────────────

bankRulesRouter.post('/', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const parsed = CreateRuleSchema.safeParse(req.body);
    if (!parsed.success) { err(res, 422, 'VALIDATION_ERROR', 'Request body validation failed.'); return; }
    const b = parsed.data;
    const { ownerId, userId } = req.rlsCtx;

    const client = await familyPool.connect();
    try {
      const out = await withOwnerRLS(client, req.rlsCtx, async c => {
        if (b.account_id) {
          const acct = await c.query(`SELECT id FROM fin_accounts WHERE id = $1`, [b.account_id]);
          if (!acct.rows.length) throw Object.assign(new Error('Account not found.'), { status: 404, code: 'ACCOUNT_NOT_FOUND' });
        }
        const rule = await c.query(
          `INSERT INTO fin_bank_rules
             (owner_id, pattern, direction, account_id, category, set_merchant_name, priority, last_modified_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
          [ownerId, b.pattern, b.direction, b.account_id ?? null, b.category,
           b.set_merchant_name || null, b.priority, userId],
        ).then(x => x.rows[0]);
        const applied = b.apply_existing ? (await applyBankRules(c, { ruleId: rule.id })).applied : 0;
        return { rule, applied };
      });
      logger.info({ entity: 'BANK_RULE', action: 'CREATED', user_id: ownerId, record_id: out.rule.id, applied: out.applied });
      ok(res, out, 201);
    } catch (e) {
      const typed = e as Error & { status?: number; code?: string };
      if (typed.status) { err(res, typed.status, typed.code ?? 'BANK_RULE_ERROR', typed.message); return; }
      throw e;
    } finally { client.release(); }
  } catch (e) { next(e); }
});

// ── PATCH /bank-rules/:id ─────────────────────────────────────────────────────

bankRulesRouter.patch('/:id', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const p = UUIDParam.safeParse(req.params);
    if (!p.success) { err(res, 422, 'VALIDATION_ERROR', 'ID must be a valid UUID.'); return; }
    const parsed = UpdateRuleSchema.safeParse(req.body);
    if (!parsed.success) { err(res, 422, 'VALIDATION_ERROR', 'Request body validation failed.'); return; }
    const b = parsed.data;

    const sets: string[] = [];
    const vals: unknown[] = [];
    const push = (col: string, v: unknown) => { vals.push(v); sets.push(`${col} = $${vals.length}`); };
    if (b.pattern !== undefined)           push('pattern', b.pattern);
    if (b.direction !== undefined)         push('direction', b.direction);
    if (b.account_id !== undefined)        push('account_id', b.account_id);
    if (b.category !== undefined)          push('category', b.category);
    if (b.set_merchant_name !== undefined) push('set_merchant_name', b.set_merchant_name || null);
    if (b.priority !== undefined)          push('priority', b.priority);
    if (b.is_active !== undefined)         push('is_active', b.is_active);
    push('last_modified_by', req.rlsCtx.userId);
    sets.push('last_modified_at = now()');
    vals.push(p.data.id);

    const client = await familyPool.connect();
    try {
      const rec = await withOwnerRLS(client, req.rlsCtx, c =>
        c.query(`UPDATE fin_bank_rules SET ${sets.join(', ')} WHERE id = $${vals.length} RETURNING *`, vals)
          .then(x => x.rows[0] ?? null),
      );
      if (!rec) { err(res, 404, 'BANK_RULE_NOT_FOUND', 'Rule not found.'); return; }
      logger.info({ entity: 'BANK_RULE', action: 'UPDATED', user_id: req.rlsCtx.ownerId, record_id: rec.id });
      ok(res, rec);
    } finally { client.release(); }
  } catch (e) { next(e); }
});

// ── DELETE /bank-rules/:id ────────────────────────────────────────────────────

bankRulesRouter.delete('/:id', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const p = UUIDParam.safeParse(req.params);
    if (!p.success) { err(res, 422, 'VALIDATION_ERROR', 'ID must be a valid UUID.'); return; }
    const client = await familyPool.connect();
    try {
      const n = await withOwnerRLS(client, req.rlsCtx, c =>
        c.query(`DELETE FROM fin_bank_rules WHERE id = $1`, [p.data.id]).then(x => x.rowCount ?? 0),
      );
      if (!n) { err(res, 404, 'BANK_RULE_NOT_FOUND', 'Rule not found.'); return; }
      logger.info({ entity: 'BANK_RULE', action: 'DELETED', user_id: req.rlsCtx.ownerId, record_id: p.data.id });
      ok(res, { deleted: true, id: p.data.id });
    } finally { client.release(); }
  } catch (e) { next(e); }
});
