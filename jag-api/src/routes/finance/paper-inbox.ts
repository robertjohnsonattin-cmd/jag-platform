// Paper Inbox — scan now, file later (jag_family 041)
//
// POST   /api/v1/finance/paper-inbox                    upload ONE scan (multipart "file") → stored + read → NEW
// GET    /api/v1/finance/paper-inbox?status=NEW         list + counts per status
// GET    /api/v1/finance/paper-inbox/:id/file           stream the scan (auth-gated — use AuthedImg / api.objectUrl)
// PATCH  /api/v1/finance/paper-inbox/:id                archive / reopen / note / suggested entity
// POST   /api/v1/finance/paper-inbox/:id/reread         run the reader again
// POST   /api/v1/finance/paper-inbox/:id/link-expense   mark FILED against an expense the client just saved
// DELETE /api/v1/finance/paper-inbox/:id                remove a paper (refused while it is a live expense's receipt)
//
// One file per POST on purpose: the reader takes a few seconds per page, so the web tab
// and the watcher send files one after another and show progress, instead of one long
// request that a proxy could time out. Nothing here posts to the GL — filing goes through
// the normal expense flow (Quick Expense → create → submit → approve).

import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import multer from 'multer';
import * as crypto from 'crypto';
import type { Readable } from 'stream';
import { withOwnerRLS } from '../../middleware/rls';
import { familyPool } from '../../db/index';
import { logger } from '../../lib/logger';
import { ok, err } from '../../lib/response';
import {
  minioClient, ensureBucket, mediaObjectKey, getObjectStream, getObjectStat, deleteObject, BUCKET_RECEIPTS,
} from '../../lib/minio';
import { extractReceipt } from '../../lib/receipt-ocr';
import { inboxColumns, archiveFileName, canDelete, canReopen, type InboxStatus } from '../../lib/paper-inbox';

export const paperInboxRouter = Router();

const ACCEPTED = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'];

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => { cb(null, ACCEPTED.includes(file.mimetype)); },
});

const UUIDParam = z.object({ id: z.string().uuid() });

const UploadFields = z.object({
  source:              z.enum(['WEB', 'WATCHER']).default('WEB'),
  suggested_entity_id: z.string().uuid().optional(),
  note:                z.string().max(500).optional(),
}).strict();

const ListQuery = z.object({
  status: z.enum(['NEW', 'FILED', 'ARCHIVED']).default('NEW'),
  limit:  z.coerce.number().int().min(1).max(500).default(200),
  offset: z.coerce.number().int().min(0).default(0),
}).strict();

const PatchBody = z.object({
  status:              z.enum(['NEW', 'ARCHIVED']).optional(),
  note:                z.string().max(500).nullable().optional(),
  suggested_entity_id: z.string().uuid().nullable().optional(),
}).strict().refine(d => Object.keys(d).length > 0, { message: 'At least one field required.' });

const LinkBody = z.object({ expense_id: z.string().uuid() }).strict();

const COLUMNS = `id, status, source, original_filename, mime_type, size_bytes, read_status, vendor, total,
  currency, to_char(doc_date, 'YYYY-MM-DD') AS doc_date, summary, category, payment_hint, fuel_litres,
  confidence, suggested_entity_id, note, expense_id, filed_at, created_at, last_modified_at`;

/** Adds the name the paper should be filed under on disk (used by the watcher and downloads). */
function present(row: Record<string, unknown>): Record<string, unknown> {
  const total = row['total'] == null ? null : parseFloat(String(row['total']));
  return {
    ...row,
    total,
    fuel_litres: row['fuel_litres'] == null ? null : parseFloat(String(row['fuel_litres'])),
    suggested_filename: archiveFileName({
      date: (row['doc_date'] as string | null) ?? null,
      vendor: (row['vendor'] as string | null) ?? null,
      total,
      currency: (row['currency'] as string | null) ?? null,
    }, String(row['original_filename'] ?? 'scan')),
  };
}

function typed(e: unknown): (Error & { status?: number; code?: string }) | null {
  return e instanceof Error && (e as { status?: number }).status ? (e as Error & { status: number; code?: string }) : null;
}

function fail(status: number, code: string, message: string): Error {
  return Object.assign(new Error(message), { status, code });
}

async function streamToBuffer(s: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of s) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as Uint8Array));
  return Buffer.concat(chunks);
}

// ── POST / — upload one scan ─────────────────────────────────────────────────

paperInboxRouter.post('/', upload.single('file'), async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    if (!req.file) { err(res, 422, 'NO_FILE', 'Attach one scan (PDF, JPEG, PNG, WebP or HEIC, max 20 MB) as "file".'); return; }
    const fields = UploadFields.safeParse(req.body ?? {});
    if (!fields.success) { err(res, 422, 'VALIDATION_ERROR', 'Invalid upload fields.'); return; }
    const { ownerId, userId } = req.rlsCtx;
    const file = req.file;
    const sha = crypto.createHash('sha256').update(file.buffer).digest('hex');
    const originalName = (file.originalname || 'scan').slice(0, 255);

    const client = await familyPool.connect();
    try {
      // Duplicate first — no reader call, no storage, for a scan we already have.
      const existing = await withOwnerRLS(client, req.rlsCtx, c =>
        c.query(`SELECT ${COLUMNS} FROM fin_paper_inbox WHERE owner_id = $1 AND file_sha256 = $2`, [ownerId, sha])
          .then(r => r.rows[0] ?? null));
      if (existing) { ok(res, { duplicate: true, item: present(existing) }); return; }

      const extract = await extractReceipt(file.buffer, file.mimetype);
      const cols = inboxColumns(extract);

      // Storage before the row — a failed put never leaves a row pointing at nothing.
      const key = mediaObjectKey(ownerId, 'paper-inbox', sha.slice(0, 16), originalName);
      await ensureBucket(BUCKET_RECEIPTS);
      await minioClient.putObject(BUCKET_RECEIPTS, key, file.buffer, file.size, { 'Content-Type': file.mimetype });

      const row = await withOwnerRLS(client, req.rlsCtx, c =>
        c.query(
          `INSERT INTO fin_paper_inbox
             (owner_id, source, original_filename, storage_bucket, storage_path, mime_type, size_bytes, file_sha256,
              read_status, vendor, total, currency, doc_date, summary, category, payment_hint, fuel_litres, confidence,
              suggested_entity_id, note, last_modified_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)
           ON CONFLICT (owner_id, file_sha256) DO NOTHING
           RETURNING ${COLUMNS}`,
          [ownerId, fields.data.source, originalName, BUCKET_RECEIPTS, key, file.mimetype, file.size, sha,
           cols.read_status, cols.vendor, cols.total, cols.currency, cols.doc_date, cols.summary, cols.category,
           cols.payment_hint, cols.fuel_litres, cols.confidence,
           fields.data.suggested_entity_id ?? null, fields.data.note ?? null, userId],
        ).then(r => r.rows[0] ?? null));

      if (!row) {
        // Same scan uploaded twice at the same moment — keep the first, drop our copy.
        void deleteObject(BUCKET_RECEIPTS, key).catch(() => undefined);
        const first = await withOwnerRLS(client, req.rlsCtx, c =>
          c.query(`SELECT ${COLUMNS} FROM fin_paper_inbox WHERE owner_id = $1 AND file_sha256 = $2`, [ownerId, sha])
            .then(r => r.rows[0]));
        ok(res, { duplicate: true, item: present(first) });
        return;
      }

      logger.info({
        entity: 'PAPER_INBOX', action: 'UPLOADED', user_id: ownerId, record_id: row.id,
        source: fields.data.source, bytes: file.size, read_status: cols.read_status,
      });
      ok(res, { duplicate: false, item: present(row) }, 201);
    } finally { client.release(); }
  } catch (e) { next(e); }
});

// ── GET / — list + counts ────────────────────────────────────────────────────

paperInboxRouter.get('/', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const q = ListQuery.safeParse(req.query);
    if (!q.success) { err(res, 422, 'VALIDATION_ERROR', 'Invalid query parameters.'); return; }
    const client = await familyPool.connect();
    try {
      const out = await withOwnerRLS(client, req.rlsCtx, async c => {
        // Oldest first for NEW (work the pile in the order it arrived); newest first otherwise.
        const order = q.data.status === 'NEW' ? 'created_at ASC' : 'COALESCE(filed_at, last_modified_at) DESC';
        const items = await c.query(
          `SELECT ${COLUMNS} FROM fin_paper_inbox WHERE status = $1 ORDER BY ${order} LIMIT $2 OFFSET $3`,
          [q.data.status, q.data.limit, q.data.offset]).then(r => r.rows);
        const counts = await c.query(`SELECT status, count(*)::int AS n FROM fin_paper_inbox GROUP BY status`)
          .then(r => Object.fromEntries(r.rows.map(x => [x.status, x.n])) as Record<string, number>);
        return { items: items.map(present), counts: { NEW: counts['NEW'] ?? 0, FILED: counts['FILED'] ?? 0, ARCHIVED: counts['ARCHIVED'] ?? 0 } };
      });
      ok(res, out);
    } finally { client.release(); }
  } catch (e) { next(e); }
});

// ── GET /:id/file — stream the scan ──────────────────────────────────────────

paperInboxRouter.get('/:id/file', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const p = UUIDParam.safeParse(req.params);
    if (!p.success) { err(res, 422, 'VALIDATION_ERROR', 'ID must be a valid UUID.'); return; }
    const client = await familyPool.connect();
    let row: { storage_bucket: string; storage_path: string; mime_type: string } | null;
    try {
      row = await withOwnerRLS(client, req.rlsCtx, c =>
        c.query(`SELECT storage_bucket, storage_path, mime_type FROM fin_paper_inbox WHERE id = $1`, [p.data.id])
          .then(r => r.rows[0] ?? null));
    } finally { client.release(); }
    if (!row) { err(res, 404, 'PAPER_NOT_FOUND', 'Paper not found.'); return; }
    const [stream, stat] = await Promise.all([
      getObjectStream(row.storage_bucket, row.storage_path),
      getObjectStat(row.storage_bucket, row.storage_path),
    ]);
    res.set({ 'Content-Type': stat.contentType || row.mime_type, 'Cache-Control': 'private, no-cache' });
    stream.pipe(res);
  } catch (e) { next(e); }
});

// ── PATCH /:id — archive / reopen / note ─────────────────────────────────────

paperInboxRouter.patch('/:id', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const p = UUIDParam.safeParse(req.params);
    if (!p.success) { err(res, 422, 'VALIDATION_ERROR', 'ID must be a valid UUID.'); return; }
    const b = PatchBody.safeParse(req.body);
    if (!b.success) { err(res, 422, 'VALIDATION_ERROR', 'Request body validation failed.'); return; }
    const { userId } = req.rlsCtx;
    const client = await familyPool.connect();
    try {
      const row = await withOwnerRLS(client, req.rlsCtx, async c => {
        const cur = await c.query<{ status: InboxStatus; expense_id: string | null }>(
          `SELECT status, expense_id FROM fin_paper_inbox WHERE id = $1 FOR UPDATE`, [p.data.id]).then(r => r.rows[0]);
        if (!cur) throw fail(404, 'PAPER_NOT_FOUND', 'Paper not found.');
        if (b.data.status === 'NEW' && cur.status !== 'NEW' && !canReopen(cur)) {
          throw fail(409, 'PAPER_FILED', 'This paper is the receipt of an expense — reverse or delete the expense first.');
        }
        if (b.data.status === 'ARCHIVED' && cur.status === 'FILED' && cur.expense_id) {
          throw fail(409, 'PAPER_FILED', 'This paper is already filed as an expense.');
        }
        const sets: string[] = ['last_modified_at = now()', 'last_modified_by = $2'];
        const params: unknown[] = [p.data.id, userId];
        const push = (v: unknown) => { params.push(v); return `$${params.length}`; };
        if (b.data.status) {
          sets.push(`status = ${push(b.data.status)}`);
          if (b.data.status === 'NEW') sets.push('expense_id = NULL', 'filed_at = NULL');
        }
        if (b.data.note !== undefined) sets.push(`note = ${push(b.data.note)}`);
        if (b.data.suggested_entity_id !== undefined) sets.push(`suggested_entity_id = ${push(b.data.suggested_entity_id)}`);
        return c.query(`UPDATE fin_paper_inbox SET ${sets.join(', ')} WHERE id = $1 RETURNING ${COLUMNS}`, params)
          .then(r => r.rows[0]);
      });
      logger.info({ entity: 'PAPER_INBOX', action: 'UPDATED', user_id: userId, record_id: p.data.id, status: b.data.status });
      ok(res, present(row));
    } catch (e) {
      const t = typed(e);
      if (t) { err(res, t.status!, t.code ?? 'PAPER_INBOX_ERROR', t.message); return; }
      throw e;
    } finally { client.release(); }
  } catch (e) { next(e); }
});

// ── POST /:id/reread — run the reader again ──────────────────────────────────

paperInboxRouter.post('/:id/reread', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const p = UUIDParam.safeParse(req.params);
    if (!p.success) { err(res, 422, 'VALIDATION_ERROR', 'ID must be a valid UUID.'); return; }
    const { userId } = req.rlsCtx;
    const client = await familyPool.connect();
    try {
      const cur = await withOwnerRLS(client, req.rlsCtx, c =>
        c.query<{ status: InboxStatus; storage_bucket: string; storage_path: string; mime_type: string }>(
          `SELECT status, storage_bucket, storage_path, mime_type FROM fin_paper_inbox WHERE id = $1`, [p.data.id])
          .then(r => r.rows[0] ?? null));
      if (!cur) { err(res, 404, 'PAPER_NOT_FOUND', 'Paper not found.'); return; }
      if (cur.status === 'FILED') { err(res, 409, 'PAPER_FILED', 'Already filed — edit the expense instead.'); return; }

      const buf = await streamToBuffer(await getObjectStream(cur.storage_bucket, cur.storage_path));
      const extract = await extractReceipt(buf, cur.mime_type);
      if (!extract) { err(res, 502, 'RECEIPT_READ_FAILED', 'The reader is not available right now — try again later or fill it in by hand.'); return; }
      const cols = inboxColumns(extract);
      const row = await withOwnerRLS(client, req.rlsCtx, c =>
        c.query(
          `UPDATE fin_paper_inbox SET read_status=$2, vendor=$3, total=$4, currency=$5, doc_date=$6, summary=$7,
             category=$8, payment_hint=$9, fuel_litres=$10, confidence=$11, last_modified_at=now(), last_modified_by=$12
           WHERE id = $1 RETURNING ${COLUMNS}`,
          [p.data.id, cols.read_status, cols.vendor, cols.total, cols.currency, cols.doc_date, cols.summary,
           cols.category, cols.payment_hint, cols.fuel_litres, cols.confidence, userId],
        ).then(r => r.rows[0]));
      logger.info({ entity: 'PAPER_INBOX', action: 'REREAD', user_id: userId, record_id: p.data.id, read_status: cols.read_status });
      ok(res, present(row));
    } finally { client.release(); }
  } catch (e) { next(e); }
});

// ── POST /:id/link-expense — mark FILED ──────────────────────────────────────
// The client has just created the expense (Quick Expense opened from this paper).
// One transaction: the paper becomes the expense's receipt (same MinIO object — no
// second upload) and the paper is marked FILED. Replaying with the same expense is a no-op.

paperInboxRouter.post('/:id/link-expense', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const p = UUIDParam.safeParse(req.params);
    if (!p.success) { err(res, 422, 'VALIDATION_ERROR', 'ID must be a valid UUID.'); return; }
    const b = LinkBody.safeParse(req.body);
    if (!b.success) { err(res, 422, 'VALIDATION_ERROR', 'expense_id (UUID) is required.'); return; }
    const { userId } = req.rlsCtx;
    const client = await familyPool.connect();
    try {
      const row = await withOwnerRLS(client, req.rlsCtx, async c => {
        const cur = await c.query<{
          status: InboxStatus; expense_id: string | null; storage_bucket: string; storage_path: string; original_filename: string;
        }>(`SELECT status, expense_id, storage_bucket, storage_path, original_filename
            FROM fin_paper_inbox WHERE id = $1 FOR UPDATE`, [p.data.id]).then(r => r.rows[0]);
        if (!cur) throw fail(404, 'PAPER_NOT_FOUND', 'Paper not found.');
        if (cur.status === 'FILED' && cur.expense_id === b.data.expense_id) {
          return c.query(`SELECT ${COLUMNS} FROM fin_paper_inbox WHERE id = $1`, [p.data.id]).then(r => r.rows[0]);
        }
        if (cur.status === 'FILED' && cur.expense_id) throw fail(409, 'PAPER_FILED', 'This paper is already filed against another expense.');

        const exp = await c.query<{ id: string; receipt_path: string | null }>(
          `SELECT id, receipt_path FROM fin_expenses WHERE id = $1 FOR UPDATE`, [b.data.expense_id]).then(r => r.rows[0]);
        if (!exp) throw fail(404, 'EXPENSE_NOT_FOUND', 'Expense not found.');
        // Never replace a receipt the expense already has.
        if (!exp.receipt_path) {
          await c.query(
            `UPDATE fin_expenses SET receipt_path = $1, receipt_filename = $2, receipt_bucket = $3, updated_at = now() WHERE id = $4`,
            [cur.storage_path, cur.original_filename, cur.storage_bucket, exp.id]);
        }
        return c.query(
          `UPDATE fin_paper_inbox SET status = 'FILED', expense_id = $2, filed_at = now(),
             last_modified_at = now(), last_modified_by = $3
           WHERE id = $1 RETURNING ${COLUMNS}`, [p.data.id, exp.id, userId]).then(r => r.rows[0]);
      });
      logger.info({ entity: 'PAPER_INBOX', action: 'FILED', user_id: userId, record_id: p.data.id, expense_id: b.data.expense_id });
      ok(res, present(row));
    } catch (e) {
      const t = typed(e);
      if (t) { err(res, t.status!, t.code ?? 'PAPER_INBOX_ERROR', t.message); return; }
      throw e;
    } finally { client.release(); }
  } catch (e) { next(e); }
});

// ── DELETE /:id ──────────────────────────────────────────────────────────────

paperInboxRouter.delete('/:id', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const p = UUIDParam.safeParse(req.params);
    if (!p.success) { err(res, 422, 'VALIDATION_ERROR', 'ID must be a valid UUID.'); return; }
    const { userId } = req.rlsCtx;
    const client = await familyPool.connect();
    try {
      const gone = await withOwnerRLS(client, req.rlsCtx, async c => {
        const cur = await c.query<{ status: InboxStatus; expense_id: string | null; storage_bucket: string; storage_path: string }>(
          `SELECT status, expense_id, storage_bucket, storage_path FROM fin_paper_inbox WHERE id = $1 FOR UPDATE`, [p.data.id])
          .then(r => r.rows[0]);
        if (!cur) throw fail(404, 'PAPER_NOT_FOUND', 'Paper not found.');
        if (!canDelete(cur)) throw fail(409, 'PAPER_FILED', 'This paper is the receipt of an expense — it cannot be deleted while the expense exists.');
        await c.query(`DELETE FROM fin_paper_inbox WHERE id = $1`, [p.data.id]);
        return cur;
      });
      // An expense that was deleted may still name this object as its receipt only if the
      // expense row survives — it doesn't (ON DELETE SET NULL brought us here), so the
      // object is ours alone. Best-effort: a leftover object is harmless, a 500 is not.
      void deleteObject(gone.storage_bucket, gone.storage_path).catch(e =>
        logger.warn({ entity: 'PAPER_INBOX', action: 'OBJECT_DELETE_FAILED', record_id: p.data.id, error_message: String(e) }));
      logger.info({ entity: 'PAPER_INBOX', action: 'DELETED', user_id: userId, record_id: p.data.id });
      ok(res, { deleted: true, id: p.data.id });
    } catch (e) {
      const t = typed(e);
      if (t) { err(res, t.status!, t.code ?? 'PAPER_INBOX_ERROR', t.message); return; }
      throw e;
    } finally { client.release(); }
  } catch (e) { next(e); }
});
