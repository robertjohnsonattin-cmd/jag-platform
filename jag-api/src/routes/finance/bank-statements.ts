// POST   /api/v1/finance/bank-statements/import    — transactions read on the PC (C:\JAG\_INTAKE → jag_post.py)
// GET    /api/v1/finance/bank-statements            — list jobs from the retired web upload (history only)
// GET    /api/v1/finance/bank-statements/:id        — job detail + status
// DELETE /api/v1/finance/bank-statements/:id        — delete job record + MinIO object (terminal states only)
//
// The web upload (POST /upload) and its nightly Ollama batch were removed 2026-11-30: statements now
// come in only through the PC drop folder, which reads them locally and posts here via /import.

import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { withOwnerRLS } from '../../middleware/rls';
import { familyPool } from '../../db/index';
import { logger } from '../../lib/logger';
import { applyBankRules } from '../../lib/bank-rules';
import { ok, err } from '../../lib/response';
import { minioClient, BUCKET_STATEMENTS } from '../../lib/minio';

export const bankStatementsRouter = Router();

const UUIDParam = z.object({ id: z.string().uuid() });

const JobQuerySchema = z.object({
  account_id: z.string().uuid().optional(),
  status:     z.enum(['PENDING','PROCESSING','COMPLETE','FAILED','PARTIAL']).optional(),
  limit:      z.coerce.number().int().min(1).max(100).default(50),
  offset:     z.coerce.number().int().min(0).default(0),
}).strict();

// ── POST /bank-statements/import (transactions read on the PC) ───────────────
// Accepts pre-extracted transaction array; no file upload, no MinIO, no job record.
// Creates fin_transactions + fin_pending_review_queue entries directly.

const ImportTransactionSchema = z.object({
  account_id:          z.string().uuid(),
  transaction_date:    z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  amount:              z.number(),
  currency:            z.string().length(3).default('TTD'),
  description:         z.string().min(1).max(500),
  merchant_name:       z.string().max(200).nullable().optional(),
  reference_number:    z.string().max(100).nullable().optional(),
  suggested_category:  z.string().max(50).optional(),
  confidence:          z.number().min(0).max(1).optional(),
  idempotency_key:     z.string().min(1).max(200),
});

const ImportTransactionsSchema = z.object({
  transactions: z.array(ImportTransactionSchema).min(1).max(500),
}).strict();

bankStatementsRouter.post('/import', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const parsed = ImportTransactionsSchema.safeParse(req.body);
    if (!parsed.success) { err(res, 422, 'VALIDATION_ERROR', 'transactions array is required (at least 1 item).'); return; }
    const { transactions } = parsed.data;
    const { ownerId } = req.rlsCtx;

    const client = await familyPool.connect();
    let imported = 0;
    let skipped  = 0;
    const importedIds: string[] = [];
    try {
      for (const tx of transactions) {
        const result = await withOwnerRLS(client, req.rlsCtx, async (c) => {
          // Verify account belongs to owner
          const acct = await c.query(
            `SELECT id FROM fin_accounts WHERE id = $1 AND is_active = true`,
            [tx.account_id],
          );
          if (!acct.rows.length) throw Object.assign(new Error(`Account ${tx.account_id} not found.`), { statusCode: 404, code: 'NOT_FOUND' });

          const txRes = await c.query(
            `INSERT INTO fin_transactions
               (owner_id, account_id, transaction_date, amount, currency,
                amount_ttd, description, merchant_name, reference_number,
                category, is_pending_review, idempotency_key)
             VALUES ($1,$2,$3,$4,$5,$4,$6,$7,$8,'UNCLASSIFIED',true,$9)
             ON CONFLICT (idempotency_key) DO NOTHING
             RETURNING id`,
            [
              ownerId, tx.account_id, tx.transaction_date, tx.amount, tx.currency,
              tx.description, tx.merchant_name ?? null, tx.reference_number ?? null,
              tx.idempotency_key,
            ],
          );
          if (!txRes.rows.length) return null;
          const txId = txRes.rows[0].id as string;

          await c.query(
            `INSERT INTO fin_pending_review_queue
               (owner_id, transaction_id, suggested_category, confidence)
             VALUES ($1,$2,$3,$4)
             ON CONFLICT DO NOTHING`,
            [ownerId, txId, tx.suggested_category ?? 'UNCLASSIFIED', tx.confidence ?? 0.5],
          );
          return txId;
        });
        if (result) { imported++; importedIds.push(result); } else { skipped++; }
      }

      // Bank rules (jag_family 040) — categorise what we just inserted. Non-fatal:
      // a rule problem must never fail an import; rows just stay UNCLASSIFIED.
      let autoCategorised = 0;
      try {
        autoCategorised = (await withOwnerRLS(client, req.rlsCtx, c => applyBankRules(c, { transactionIds: importedIds }))).applied;
      } catch (ruleErr) {
        logger.warn({ entity: 'BANK_RULE', action: 'APPLY_ON_IMPORT_FAILED', user_id: ownerId, error_message: (ruleErr as Error).message });
      }

      logger.info({ entity: 'FINANCE', action: 'BANK_STMT_IMPORTED', user_id: ownerId, imported, skipped, auto_categorised: autoCategorised, source: 'LOCAL_SCRIPT' });
      ok(res, { imported, skipped, auto_categorised: autoCategorised }, 201);
    } catch (e: unknown) {
      const typed = e as { statusCode?: number; code?: string; message?: string };
      if (typed.statusCode) { err(res, typed.statusCode, typed.code ?? 'ERROR', typed.message ?? 'Error'); return; }
      next(e);
    } finally { client.release(); }
  } catch (e) { next(e); }
});

// ── GET /bank-statements ──────────────────────────────────────────────────────

bankStatementsRouter.get('/', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const parsed = JobQuerySchema.safeParse(req.query);
    if (!parsed.success) { err(res, 422, 'VALIDATION_ERROR', 'Invalid query parameters.'); return; }
    const { account_id, status, limit, offset } = parsed.data;

    const client = await familyPool.connect();
    try {
      const rows = await withOwnerRLS(client, req.rlsCtx, (c) => {
        const params: unknown[] = [];
        const push = (v: unknown) => { params.push(v); return `$${params.length}`; };
        const where: string[] = [];
        if (account_id) where.push(`account_id = ${push(account_id)}`);
        if (status)     where.push(`status = ${push(status)}`);
        const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
        params.push(limit, offset);
        return c.query(
          `SELECT id, account_id, status, file_name, mime_type, statement_from, statement_to,
                  rows_parsed, rows_imported, rows_skipped, error_detail,
                  started_at, completed_at, created_at, updated_at
           FROM   fin_bank_statement_jobs ${clause}
           ORDER  BY created_at DESC
           LIMIT  $${params.length - 1} OFFSET $${params.length}`,
          params,
        ).then(r => r.rows);
      });
      ok(res, rows);
    } finally { client.release(); }
  } catch (e) { next(e); }
});

// ── GET /bank-statements/:id ──────────────────────────────────────────────────

bankStatementsRouter.get('/:id', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const parsed = UUIDParam.safeParse(req.params);
    if (!parsed.success) { err(res, 422, 'VALIDATION_ERROR', 'Invalid UUID.'); return; }

    const client = await familyPool.connect();
    try {
      const row = await withOwnerRLS(client, req.rlsCtx, (c) =>
        c.query(`SELECT * FROM fin_bank_statement_jobs WHERE id = $1`, [parsed.data.id])
          .then(r => r.rows[0] ?? null),
      );
      if (!row) { err(res, 404, 'NOT_FOUND', 'Job not found.'); return; }
      ok(res, row);
    } finally { client.release(); }
  } catch (e) { next(e); }
});

// ── DELETE /bank-statements/:id ───────────────────────────────────────────────
// Deletes the MinIO object and the job record.
// Only allowed for terminal states: COMPLETE, PARTIAL, FAILED.
// Transactions already imported are NOT deleted.

bankStatementsRouter.delete('/:id', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const parsed = UUIDParam.safeParse(req.params);
    if (!parsed.success) { err(res, 422, 'VALIDATION_ERROR', 'Invalid UUID.'); return; }
    const { ownerId } = req.rlsCtx;

    const client = await familyPool.connect();
    try {
      const job = await withOwnerRLS(client, req.rlsCtx, (c) =>
        c.query(`SELECT * FROM fin_bank_statement_jobs WHERE id = $1`, [parsed.data.id])
          .then(r => r.rows[0] ?? null),
      );
      if (!job) { err(res, 404, 'NOT_FOUND', 'Job not found.'); return; }

      const terminal = ['COMPLETE', 'PARTIAL', 'FAILED'];
      if (!terminal.includes(job.status)) {
        err(res, 409, 'CONFLICT', `Cannot delete a job in ${job.status} status. Wait for it to finish.`);
        return;
      }

      // Delete MinIO object — log failure but don't block the record deletion
      try {
        await minioClient.removeObject(BUCKET_STATEMENTS, job.storage_path);
        logger.info({ entity: 'MINIO', action: 'OBJECT_DELETED', bucket: BUCKET_STATEMENTS, key: job.storage_path });
      } catch (minioErr) {
        logger.warn({ entity: 'MINIO', action: 'OBJECT_DELETE_FAILED', key: job.storage_path, error: (minioErr as Error).message });
      }

      await withOwnerRLS(client, req.rlsCtx, (c) =>
        c.query(`DELETE FROM fin_bank_statement_jobs WHERE id = $1`, [parsed.data.id]),
      );

      logger.info({ entity: 'FINANCE', action: 'BANK_STATEMENT_DELETED', user_id: ownerId, record_id: parsed.data.id });
      ok(res, { deleted: true });
    } finally { client.release(); }
  } catch (e) { next(e); }
});
