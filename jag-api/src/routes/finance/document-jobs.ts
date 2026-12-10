// Loan / investment / insurance statements waiting for review, then approval.
//
// POST   /api/v1/finance/document-jobs/import         — data read on the PC (C:\JAG\_INTAKE → jag_post.py), lands in REVIEW
// GET    /api/v1/finance/document-jobs                — list jobs (newest first)
// GET    /api/v1/finance/document-jobs/:id            — job detail + extracted data
// POST   /api/v1/finance/document-jobs/:id/approve    — write extracted_data to target table
// DELETE /api/v1/finance/document-jobs/:id            — delete job (terminal states)
//
// doc_type LOAN      → fin_mortgages_loans
// doc_type INVESTMENT → fin_investments (one or more holdings per statement)
// doc_type INSURANCE → fin_insurance_policies
//
// Until 2026-11-30 files were also uploaded here (POST /upload → MinIO → nightly Ollama batch on the PC,
// woken by POST /trigger over an SSE /listen channel). That path was removed: documents now come in only
// through the PC drop folder. Older jobs still carry a MinIO storage_path; imported ones carry
// "local:<file name>" because the original stays in Robert's own filing folders and is never touched here.

import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { withOwnerRLS } from '../../middleware/rls';
import { familyPool } from '../../db/index';
import { logger } from '../../lib/logger';
import { ok, err } from '../../lib/response';
import { minioClient, BUCKET_DOCUMENTS } from '../../lib/minio';

export const documentJobsRouter = Router();

const DOC_TYPES = ['LOAN', 'INVESTMENT', 'INSURANCE'] as const;
type DocType = typeof DOC_TYPES[number];

const UUIDParam = z.object({ id: z.string().uuid() });

const JobQuerySchema = z.object({
  doc_type: z.enum(DOC_TYPES).optional(),
  status:   z.enum(['PENDING','PROCESSING','REVIEW','APPROVED','FAILED']).optional(),
  limit:    z.coerce.number().int().min(1).max(100).default(50),
  offset:   z.coerce.number().int().min(0).default(0),
}).strict();

// Same shapes the extraction prompts produce (digital-os jag_ingest.py DOC_PROMPTS). Kept loose on purpose:
// a model can return nulls or extra fields. Nothing is written to loans/investments/insurance until Robert
// approves the job, where overrides are validated and the target tables' constraints apply.
const ImportBodySchema = z.object({
  doc_type:        z.enum(DOC_TYPES),
  file_name:       z.string().min(1).max(300),
  idempotency_key: z.string().min(1).max(200),
  extracted_data:  z.record(z.string(), z.unknown()),
}).strict();

/** Imported jobs point at a file on the PC, not at MinIO. */
export const LOCAL_PREFIX = 'local:';

async function removeStoredFile(storagePath: string): Promise<void> {
  if (!storagePath || storagePath.startsWith(LOCAL_PREFIX)) return;
  try {
    await minioClient.removeObject(BUCKET_DOCUMENTS, storagePath);
    logger.info({ entity: 'MINIO', action: 'OBJECT_DELETED', bucket: BUCKET_DOCUMENTS, key: storagePath });
  } catch (minioErr) {
    logger.warn({ entity: 'MINIO', action: 'OBJECT_DELETE_FAILED', key: storagePath, error: (minioErr as Error).message });
  }
}

// ── Approve body schemas per doc_type ─────────────────────────────────────────
// The approve endpoint takes owner_entity_id (required) plus optional overrides
// that are merged over the Ollama-extracted data before writing to the DB.

const ApproveLoanSchema = z.object({
  owner_entity_id: z.string().uuid(),
  account_id:      z.string().uuid().optional(),
  overrides: z.object({
    lender_name:            z.string().max(200).optional(),
    loan_type:              z.enum(['MORTGAGE','CAR_LOAN','PERSONAL_LOAN','BUSINESS_LOAN','OVERDRAFT','OTHER']).optional(),
    original_principal:     z.number().positive().optional(),
    outstanding_balance:    z.number().min(0).optional(),
    currency:               z.string().length(3).optional(),
    interest_rate:          z.number().min(0).max(100).optional(),
    interest_type:          z.enum(['FIXED','VARIABLE']).optional(),
    monthly_payment:        z.number().positive().optional(),
    start_date:             z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    maturity_date:          z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    collateral_description: z.string().max(500).optional(),
    notes:                  z.string().max(2000).optional(),
  }).optional(),
}).strict();

const ApproveInvestmentSchema = z.object({
  owner_entity_id: z.string().uuid(),
  account_id:      z.string().uuid().optional(),
  overrides: z.object({
    holdings: z.array(z.object({
      asset_name:            z.string().max(200).optional(),
      investment_type:       z.enum(['EQUITY','BOND','MUTUAL_FUND','ETF','UNIT_TRUST','REAL_ESTATE','PRIVATE_EQUITY','CASH_EQUIVALENT','ANNUITY','OTHER']).optional(),
      ticker_symbol:         z.string().max(20).optional(),
      units_held:            z.number().min(0).optional(),
      average_cost_per_unit: z.number().positive().optional(),
      current_price:         z.number().positive().optional(),
      currency:              z.string().length(3).optional(),
      current_value_ttd:     z.number().optional(),
      purchase_date:         z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      maturity_date:         z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      notes:                 z.string().max(2000).optional(),
    })).optional(),
  }).optional(),
}).strict();

const ApproveInsuranceSchema = z.object({
  owner_entity_id: z.string().uuid(),
  overrides: z.object({
    policy_number:      z.string().max(100).optional(),
    insurer_name:       z.string().max(200).optional(),
    broker_name:        z.string().max(200).optional(),
    policy_type:        z.enum(['PROPERTY','VEHICLE','LIABILITY','LIFE','HEALTH','BUSINESS_INTERRUPTION','MARINE','PROFESSIONAL_INDEMNITY','OTHER']).optional(),
    insured_asset_type: z.enum(['VEHICLE','PROPERTY','BUSINESS','PERSON','OTHER']).optional(),
    coverage_amount:    z.number().positive().optional(),
    coverage_amount_ttd: z.number().positive().optional(),
    currency:           z.string().length(3).optional(),
    premium_amount:     z.number().positive().optional(),
    premium_amount_ttd: z.number().positive().optional(),
    premium_frequency:  z.enum(['MONTHLY','QUARTERLY','SEMI_ANNUAL','ANNUAL','ONE_OFF']).optional(),
    start_date:         z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    expiry_date:        z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    renewal_alert_days: z.number().int().min(7).max(365).optional(),
    notes:              z.string().optional(),
  }).optional(),
}).strict();

// ── POST /document-jobs/import ────────────────────────────────────────────────
// Idempotent on idempotency_key: a replay returns the existing job with 200.

documentJobsRouter.post('/import', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const parsed = ImportBodySchema.safeParse(req.body);
    if (!parsed.success) { err(res, 422, 'VALIDATION_ERROR', parsed.error.issues[0]?.message ?? 'Invalid body.'); return; }
    const { doc_type, file_name, idempotency_key, extracted_data } = parsed.data;
    const { ownerId } = req.rlsCtx;

    const client = await familyPool.connect();
    try {
      const rec = await withOwnerRLS(client, req.rlsCtx, (c) =>
        c.query(
          `INSERT INTO fin_document_jobs
             (owner_id, doc_type, status, file_name, storage_path, mime_type, extracted_data,
              idempotency_key, completed_at)
           VALUES ($1,$2,'REVIEW',$3,$4,'application/octet-stream',$5,$6, now())
           ON CONFLICT (idempotency_key) DO NOTHING
           RETURNING *`,
          [ownerId, doc_type, file_name, LOCAL_PREFIX + file_name, JSON.stringify(extracted_data), idempotency_key],
        ).then(r => r.rows[0] ?? null),
      );

      if (!rec) {
        const existing = await withOwnerRLS(client, req.rlsCtx, (c) =>
          c.query(`SELECT * FROM fin_document_jobs WHERE idempotency_key = $1`, [idempotency_key])
            .then(r => r.rows[0]),
        );
        ok(res, existing, 200);
        return;
      }

      logger.info({ entity: 'FINANCE', action: 'DOCUMENT_JOB_IMPORTED', user_id: ownerId, record_id: rec.id, doc_type });
      ok(res, rec, 201);
    } finally { client.release(); }
  } catch (e) { next(e); }
});

// ── GET /document-jobs ────────────────────────────────────────────────────────

documentJobsRouter.get('/', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const parsed = JobQuerySchema.safeParse(req.query);
    if (!parsed.success) { err(res, 422, 'VALIDATION_ERROR', 'Invalid query parameters.'); return; }
    const { doc_type, status, limit, offset } = parsed.data;

    const client = await familyPool.connect();
    try {
      const rows = await withOwnerRLS(client, req.rlsCtx, (c) => {
        const params: unknown[] = [];
        const push = (v: unknown) => { params.push(v); return `$${params.length}`; };
        const where: string[] = [];
        if (doc_type) where.push(`doc_type = ${push(doc_type)}`);
        if (status)   where.push(`status = ${push(status)}`);
        const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
        params.push(limit, offset);
        return c.query(
          `SELECT id, doc_type, status, file_name, mime_type, extracted_data,
                  target_record_ids, error_detail, started_at, completed_at, created_at, updated_at
           FROM   fin_document_jobs ${clause}
           ORDER  BY created_at DESC
           LIMIT  $${params.length - 1} OFFSET $${params.length}`,
          params,
        ).then(r => r.rows);
      });
      ok(res, rows);
    } finally { client.release(); }
  } catch (e) { next(e); }
});

// ── GET /document-jobs/:id ────────────────────────────────────────────────────

documentJobsRouter.get('/:id', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const parsed = UUIDParam.safeParse(req.params);
    if (!parsed.success) { err(res, 422, 'VALIDATION_ERROR', 'Invalid UUID.'); return; }

    const client = await familyPool.connect();
    try {
      const row = await withOwnerRLS(client, req.rlsCtx, (c) =>
        c.query(`SELECT * FROM fin_document_jobs WHERE id = $1`, [parsed.data.id])
          .then(r => r.rows[0] ?? null),
      );
      if (!row) { err(res, 404, 'NOT_FOUND', 'Job not found.'); return; }
      ok(res, row);
    } finally { client.release(); }
  } catch (e) { next(e); }
});

// ── POST /document-jobs/:id/approve ──────────────────────────────────────────
// Merges override fields over extracted_data and writes to the target table.
// Returns the created record(s) and marks the job APPROVED.

documentJobsRouter.post('/:id/approve', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const paramParsed = UUIDParam.safeParse(req.params);
    if (!paramParsed.success) { err(res, 422, 'VALIDATION_ERROR', 'Invalid UUID.'); return; }
    const { id } = paramParsed.data;
    const { ownerId } = req.rlsCtx;

    const client = await familyPool.connect();
    try {
      const job = await withOwnerRLS(client, req.rlsCtx, (c) =>
        c.query(`SELECT * FROM fin_document_jobs WHERE id = $1`, [id])
          .then(r => r.rows[0] ?? null),
      );
      if (!job) { err(res, 404, 'NOT_FOUND', 'Job not found.'); return; }
      if (job.status !== 'REVIEW') {
        err(res, 409, 'CONFLICT', `Job is in ${job.status} status — can only approve REVIEW jobs.`);
        return;
      }
      if (!job.extracted_data) {
        err(res, 409, 'CONFLICT', 'No extracted data on this job yet.');
        return;
      }

      const docType: DocType = job.doc_type;
      let createdIds: string[] = [];

      if (docType === 'LOAN') {
        const bodyParsed = ApproveLoanSchema.safeParse(req.body);
        if (!bodyParsed.success) { err(res, 422, 'VALIDATION_ERROR', 'owner_entity_id is required.'); return; }
        const { owner_entity_id, account_id, overrides } = bodyParsed.data;
        const ex = job.extracted_data as Record<string, unknown>;
        const d = { ...ex, ...(overrides ?? {}) } as Record<string, unknown>;

        const rec = await withOwnerRLS(client, req.rlsCtx, (c) =>
          c.query(
            `INSERT INTO fin_mortgages_loans
               (owner_id, owner_entity_id, account_id, loan_type, lender_name,
                original_principal, outstanding_balance, currency, interest_rate,
                interest_type, monthly_payment, start_date, maturity_date,
                collateral_description, notes)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
             RETURNING id`,
            [
              ownerId, owner_entity_id, account_id ?? null,
              d['loan_type'] ?? 'OTHER',
              d['lender_name'] ?? 'Unknown',
              d['original_principal'] ?? 0,
              d['outstanding_balance'] ?? 0,
              d['currency'] ?? 'TTD',
              d['interest_rate'] ?? 0,
              d['interest_type'] ?? 'FIXED',
              d['monthly_payment'] ?? null,
              d['start_date'] ?? null,
              d['maturity_date'] ?? null,
              d['collateral_description'] ?? null,
              d['notes'] ?? null,
            ],
          ).then(r => r.rows[0]),
        );
        createdIds = [rec.id as string];
        logger.info({ entity: 'FINANCE', action: 'LOAN_IMPORTED', user_id: ownerId, record_id: rec.id, job_id: id });

      } else if (docType === 'INVESTMENT') {
        const bodyParsed = ApproveInvestmentSchema.safeParse(req.body);
        if (!bodyParsed.success) { err(res, 422, 'VALIDATION_ERROR', 'owner_entity_id is required.'); return; }
        const { owner_entity_id, account_id, overrides } = bodyParsed.data;

        const ex = job.extracted_data as { institution_name?: string; as_of_date?: string; holdings?: unknown[] };
        const holdings = overrides?.holdings ?? (ex.holdings as Record<string, unknown>[] | undefined) ?? [];
        if (!holdings.length) {
          err(res, 422, 'VALIDATION_ERROR', 'No holdings found in extracted data. Provide overrides.holdings.');
          return;
        }

        for (const h of holdings as Record<string, unknown>[]) {
          const rec = await withOwnerRLS(client, req.rlsCtx, (c) =>
            c.query(
              `INSERT INTO fin_investments
                 (owner_id, owner_entity_id, account_id, investment_type, asset_name,
                  ticker_symbol, units_held, average_cost_per_unit, current_price,
                  currency, current_value_ttd, institution_name, purchase_date, maturity_date, notes)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
               RETURNING id`,
              [
                ownerId, owner_entity_id, account_id ?? null,
                h['investment_type'] ?? 'OTHER',
                h['asset_name'] ?? 'Unknown',
                h['ticker_symbol'] ?? null,
                h['units_held'] ?? 0,
                h['average_cost_per_unit'] ?? null,
                h['current_price'] ?? null,
                h['currency'] ?? 'TTD',
                h['current_value_ttd'] ?? null,
                ex.institution_name ?? null,
                h['purchase_date'] ?? null,
                h['maturity_date'] ?? null,
                h['notes'] ?? null,
              ],
            ).then(r => r.rows[0]),
          );
          createdIds.push(rec.id as string);
        }
        logger.info({ entity: 'FINANCE', action: 'INVESTMENTS_IMPORTED', user_id: ownerId, count: createdIds.length, job_id: id });

      } else if (docType === 'INSURANCE') {
        const bodyParsed = ApproveInsuranceSchema.safeParse(req.body);
        if (!bodyParsed.success) { err(res, 422, 'VALIDATION_ERROR', 'owner_entity_id is required.'); return; }
        const { owner_entity_id, overrides } = bodyParsed.data;
        const ex = job.extracted_data as Record<string, unknown>;
        const d = { ...ex, ...(overrides ?? {}) } as Record<string, unknown>;

        // TTD amounts: if currency is TTD use amount directly; otherwise caller must provide via overrides
        const currency = String(d['currency'] ?? 'TTD').toUpperCase();
        const coverageAmt    = Number(d['coverage_amount']     ?? 0);
        const premiumAmt     = Number(d['premium_amount']      ?? 0);
        const coverageAmtTTD = d['coverage_amount_ttd']  != null ? Number(d['coverage_amount_ttd'])  : (currency === 'TTD' ? coverageAmt : null);
        const premiumAmtTTD  = d['premium_amount_ttd']   != null ? Number(d['premium_amount_ttd'])   : (currency === 'TTD' ? premiumAmt  : null);

        if (!coverageAmtTTD || !premiumAmtTTD) {
          err(res, 422, 'VALIDATION_ERROR', 'coverage_amount_ttd and premium_amount_ttd are required when currency is not TTD. Provide via overrides.');
          return;
        }

        const rec = await withOwnerRLS(client, req.rlsCtx, (c) =>
          c.query(
            `INSERT INTO fin_insurance_policies
               (owner_id, owner_entity_id, policy_number, insurer_name, broker_name,
                policy_type, insured_asset_type, coverage_amount, currency,
                coverage_amount_ttd, premium_amount, premium_amount_ttd,
                premium_frequency, start_date, expiry_date, renewal_alert_days, notes)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
             RETURNING id`,
            [
              ownerId, owner_entity_id,
              d['policy_number']      ?? 'UNKNOWN',
              d['insurer_name']       ?? 'Unknown',
              d['broker_name']        ?? null,
              d['policy_type']        ?? 'OTHER',
              d['insured_asset_type'] ?? 'OTHER',
              coverageAmt, currency, coverageAmtTTD, premiumAmt, premiumAmtTTD,
              d['premium_frequency']  ?? 'ANNUAL',
              d['start_date']         ?? null,
              d['expiry_date']        ?? null,
              d['renewal_alert_days'] ?? 60,
              d['notes']              ?? null,
            ],
          ).then(r => r.rows[0]),
        );
        createdIds = [rec.id as string];
        logger.info({ entity: 'FINANCE', action: 'INSURANCE_IMPORTED', user_id: ownerId, record_id: rec.id, job_id: id });
      }

      // Mark job APPROVED with target record IDs
      await withOwnerRLS(client, req.rlsCtx, (c) =>
        c.query(
          `UPDATE fin_document_jobs
           SET status = 'APPROVED', target_record_ids = $2, completed_at = now(), updated_at = now()
           WHERE id = $1`,
          [id, createdIds],
        ),
      );

      // Old web-uploaded jobs: drop the MinIO copy now the data is in the DB. Imported jobs: nothing to do.
      await removeStoredFile(job.storage_path as string);

      ok(res, { approved: true, target_record_ids: createdIds });
    } catch (e) { next(e); } finally { client.release(); }
  } catch (e) { next(e); }
});

// ── DELETE /document-jobs/:id ─────────────────────────────────────────────────
// Terminal states only (REVIEW, APPROVED, FAILED).

documentJobsRouter.delete('/:id', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const parsed = UUIDParam.safeParse(req.params);
    if (!parsed.success) { err(res, 422, 'VALIDATION_ERROR', 'Invalid UUID.'); return; }
    const { ownerId } = req.rlsCtx;

    const client = await familyPool.connect();
    try {
      const job = await withOwnerRLS(client, req.rlsCtx, (c) =>
        c.query(`SELECT * FROM fin_document_jobs WHERE id = $1`, [parsed.data.id])
          .then(r => r.rows[0] ?? null),
      );
      if (!job) { err(res, 404, 'NOT_FOUND', 'Job not found.'); return; }

      const terminal = ['REVIEW', 'APPROVED', 'FAILED'];
      if (!terminal.includes(job.status as string)) {
        err(res, 409, 'CONFLICT', `Cannot delete a job in ${job.status} status. Wait for processing to finish.`);
        return;
      }

      // APPROVED jobs already dropped their MinIO copy on approve
      if (job.status !== 'APPROVED') await removeStoredFile(job.storage_path as string);

      await withOwnerRLS(client, req.rlsCtx, (c) =>
        c.query(`DELETE FROM fin_document_jobs WHERE id = $1`, [parsed.data.id]),
      );

      logger.info({ entity: 'FINANCE', action: 'DOCUMENT_JOB_DELETED', user_id: ownerId, record_id: parsed.data.id });
      ok(res, { deleted: true });
    } catch (e) { next(e); } finally { client.release(); }
  } catch (e) { next(e); }
});
