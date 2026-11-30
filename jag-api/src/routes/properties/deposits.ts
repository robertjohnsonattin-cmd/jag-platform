// GET    /api/v1/properties/deposits
// POST   /api/v1/properties/deposits
// GET    /api/v1/properties/deposits/:id
// PATCH  /api/v1/properties/deposits/:id/reconcile
// GET    /api/v1/properties/deposits/:id/receipt

import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { withOwnerRLS } from '../../middleware/rls';
import { propertiesPool } from '../../db/index';
import { logger } from '../../lib/logger';
import { ok, err } from '../../lib/response';
import { sendTemplate } from '../../lib/whatsapp';
import { nextDocNumber } from '../../lib/doc-numbers';
import { depositRecipient } from '../../lib/tenant-lookup';
import { escapeHtml, isoDate } from '../../lib/html';
import type { PoolClient } from 'pg';

export const depositsRouter = Router();

const IdParam = z.object({ id: z.string().uuid() });
const PayMethodEnum = z.enum(['BANK_TRANSFER','CHEQUE','CASH']);

export const CreateDepositSchema = z.object({
  unit_id:           z.string().uuid(),
  lease_id:          z.string().uuid().optional(),
  application_id:    z.string().uuid().optional(),
  tenant_id:         z.string().uuid().optional(),
  tenant_name:       z.string().min(1).max(200),
  amount_ttd:        z.number().positive(),
  months_equivalent: z.number().positive().optional(),
  payment_method:    PayMethodEnum.optional(),
  received_date:     z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  reference_bank:    z.string().max(100).optional(),
  reference_number:  z.string().max(100).optional(),
  held_in_account:   z.string().max(200).optional(),
  idempotency_key:   z.string().min(1).max(100),
}).strict();

const ReconcileSchema = z.object({
  deductions_ttd:   z.number().min(0),
  deduction_notes:  z.string().optional(),
  refund_amount_ttd: z.number().min(0),
  refund_date:      z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  status:           z.enum(['PARTIALLY_RETURNED','RETURNED','FORFEITED']),
  tenant_signed_off: z.boolean().optional(),
}).strict();

depositsRouter.get('/', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const ownerId = req.rlsCtx.userId;
    if (!ownerId) return void res.status(401).json(err('Unauthorised', 'UNAUTHORIZED'));

    const unitId = req.query['unit_id'] as string | undefined;
    const tenantId = req.query['tenant_id'] as string | undefined;
    const rows = await withOwnerRLS(propertiesPool, ownerId, async client => {
      const conds: string[] = [];
      const vals: unknown[] = [ownerId];
      if (unitId) { vals.push(unitId); conds.push(`d.unit_id = $${vals.length}`); }
      if (tenantId) { vals.push(tenantId); conds.push(`d.tenant_id = $${vals.length}`); }
      const where = conds.length ? ' AND ' + conds.join(' AND ') : '';
      const { rows: r } = await client.query(
        `SELECT d.*, u.unit_number, p.name AS property_name
         FROM prop_deposits d
         JOIN prop_units u ON u.id = d.unit_id
         LEFT JOIN prop_properties p ON p.id = u.property_id
         WHERE d.owner_id = $1${where}
         ORDER BY d.received_date DESC LIMIT 200`,
        vals,
      );
      return r;
    });
    res.json(ok(rows));
  } catch (e) { next(e); }
});

export type CreateDepositInput = z.infer<typeof CreateDepositSchema>;
export type DepositRow = Record<string, unknown> & { id: string; tenant_id: string | null; receipt_number: string };

/**
 * Inserts a deposit inside the caller's transaction (the route below, and the
 * lease move-in step in lease-lifecycle.ts). Sends nothing: call
 * sendDepositReceipt() after COMMIT.
 */
export async function createDepositTx(
  client: PoolClient, ownerId: string, body: CreateDepositInput,
): Promise<{ row: DepositRow; unitNumber: string | undefined; replay: boolean }> {
  // STD-11: a repeat of a request that already succeeded (same idempotency
  // key — a retry after a timeout or an error shown for a save that worked)
  // returns the deposit already on file. No second row, no second receipt.
  const { rows: [already] } = await client.query(
    `SELECT * FROM prop_deposits WHERE idempotency_key = $1`, [body.idempotency_key],
  );
  if (already) return { row: already, unitNumber: undefined, replay: true };

  // Same transaction as the INSERT below — the number's lock lasts until COMMIT.
  const receiptNumber = await nextDocNumber(client, 'DEPOSIT_RECEIPT');

  // A deposit is often taken right after an application is APPROVED, before
  // any lease exists -- and just as often for a tenant who never went through
  // the application flow at all. Resolve tenant_id from the most direct link
  // available: an explicit tenant, then a lease, then an application. Only if
  // all three are absent does it stay null (and the 063 backfill or the lease
  // backfill in POST /properties/:propertyId/leases can still recover it).
  let tenantId: string | null = body.tenant_id ?? null;
  if (!tenantId && body.lease_id) {
    const { rows: [la] } = await client.query(
      `SELECT tenant_id FROM prop_lease_agreements WHERE id = $1`, [body.lease_id],
    );
    tenantId = la?.tenant_id ?? null;
  }
  if (!tenantId && body.application_id) {
    const { rows: [ap] } = await client.query(
      `SELECT tenant_id FROM prop_applications WHERE id = $1`, [body.application_id],
    );
    tenantId = ap?.tenant_id ?? null;
  }

  const { rows: unitRows } = await client.query(`SELECT unit_number FROM prop_units WHERE id = $1`, [body.unit_id]);

  const { rows } = await client.query(
    `INSERT INTO prop_deposits (owner_id, unit_id, lease_id, application_id, tenant_id, tenant_name,
       amount_ttd, months_equivalent, payment_method, received_date, reference_bank, reference_number,
       held_in_account, receipt_number, idempotency_key)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
    [ownerId, body.unit_id, body.lease_id ?? null, body.application_id ?? null, tenantId, body.tenant_name,
     body.amount_ttd, body.months_equivalent ?? null, body.payment_method ?? null, body.received_date,
     body.reference_bank ?? null, body.reference_number ?? null, body.held_in_account ?? null,
     receiptNumber, body.idempotency_key],
  );
  return { row: rows[0], unitNumber: unitRows[0]?.unit_number as string | undefined, replay: false };
}

/**
 * JAG_ONB_001 — the deposit receipt WhatsApp (tenant → application → unit's
 * lease; see depositRecipient()). Call only after the deposit row is
 * committed, and never let it turn a saved deposit into an error: the old
 * lookup read tenant_phone/tenant_name off prop_lease_agreements (no such
 * columns), threw on every call, and the client's retry recorded a second
 * deposit.
 */
export async function sendDepositReceipt(
  ownerId: string, row: DepositRow, body: CreateDepositInput, unitNumber: string | undefined,
): Promise<void> {
  if (!body.payment_method) return;
  try {
    const recipient = await withOwnerRLS(propertiesPool, ownerId, client =>
      depositRecipient(client, { tenant_id: row.tenant_id, application_id: body.application_id, unit_id: body.unit_id }));
    if (recipient?.tenant_phone) {
      sendTemplate({
        to: recipient.tenant_phone,
        templateName: 'jag_onb_deposit_receipt_v2',
        components: [{ type: 'body', parameters: [
          { type: 'text', text: recipient.tenant_name ?? body.tenant_name },
          { type: 'text', text: `TTD $${body.amount_ttd.toFixed(2)}` },
          { type: 'text', text: body.received_date },
          { type: 'text', text: body.payment_method ?? 'BANK_TRANSFER' },
          { type: 'text', text: unitNumber ?? body.unit_id.slice(0, 8) },
          { type: 'text', text: row.receipt_number },
        ]}],
      }).catch(e => logger.warn({ entity: 'PROPERTIES', action: 'WA_DEPOSIT_RECEIPT_FAILED', error_message: (e as Error).message }));
    }
  } catch (e) {
    logger.warn({ entity: 'PROPERTIES', action: 'WA_DEPOSIT_RECEIPT_LOOKUP_FAILED', record_id: row.id, error_message: (e as Error).message });
  }
}

depositsRouter.post('/', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const ownerId = req.rlsCtx.userId;
    if (!ownerId) return void res.status(401).json(err('Unauthorised', 'UNAUTHORIZED'));
    const body = CreateDepositSchema.parse(req.body);

    const inserted = await withOwnerRLS(propertiesPool, ownerId, client => createDepositTx(client, ownerId, body));
    const row = inserted.row;
    if (inserted.replay) {
      logger.info({ entity: 'PROPERTIES', action: 'DEPOSIT_REPLAYED', record_id: row.id, user_id: ownerId });
      return void res.status(200).json(ok(row));
    }
    logger.info({ entity: 'PROPERTIES', action: 'DEPOSIT_RECORDED', record_id: row.id, user_id: ownerId });
    await sendDepositReceipt(ownerId, row, body, inserted.unitNumber);

    res.status(201).json(ok(row));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === '23505') {
      return void res.status(409).json(err('Duplicate deposit (idempotency key already used)', 'CONFLICT'));
    }
    next(e);
  }
});

depositsRouter.get('/:id', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const ownerId = req.rlsCtx.userId;
    if (!ownerId) return void res.status(401).json(err('Unauthorised', 'UNAUTHORIZED'));
    const { id } = IdParam.parse(req.params);

    const row = await withOwnerRLS(propertiesPool, ownerId, async client => {
      const { rows } = await client.query(
        `SELECT d.*, u.unit_number, p.name AS property_name, p.address_line1
         FROM prop_deposits d
         JOIN prop_units u ON u.id = d.unit_id
         LEFT JOIN prop_properties p ON p.id = u.property_id
         WHERE d.id = $1 AND d.owner_id = $2`,
        [id, ownerId],
      );
      return rows[0] ?? null;
    });
    if (!row) return void res.status(404).json(err('Deposit not found', 'NOT_FOUND'));
    res.json(ok(row));
  } catch (e) { next(e); }
});

depositsRouter.patch('/:id/reconcile', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const ownerId = req.rlsCtx.userId;
    if (!ownerId) return void res.status(401).json(err('Unauthorised', 'UNAUTHORIZED'));
    const { id } = IdParam.parse(req.params);
    const body = ReconcileSchema.parse(req.body);

    const row = await withOwnerRLS(propertiesPool, ownerId, async client => {
      const { rows } = await client.query(
        `UPDATE prop_deposits
         SET status = $1, deductions_ttd = $2, deduction_notes = $3,
             refund_amount_ttd = $4, refund_date = $5, tenant_signed_off = $6
         WHERE id = $7 AND owner_id = $8 AND status = 'HELD' RETURNING *`,
        [body.status, body.deductions_ttd, body.deduction_notes ?? null,
         body.refund_amount_ttd, body.refund_date ?? null, body.tenant_signed_off ?? false,
         id, ownerId],
      );
      return rows[0] ?? null;
    });
    if (!row) return void res.status(404).json(err('Deposit not found or not in HELD status', 'NOT_FOUND'));

    // JAG_REN_002 — queue deposit recon for owner approval before sending to tenant.
    // The reconciliation is already committed; a failed lookup/queue is logged,
    // never returned as an error (the old lookup read nonexistent lease columns,
    // failed every time, and a retry then 404'd because the deposit was no
    // longer HELD).
    try {
      const { contact, unitNumber } = await withOwnerRLS(propertiesPool, ownerId, async client => {
        const c = await depositRecipient(client, { tenant_id: row.tenant_id, application_id: row.application_id, unit_id: row.unit_id });
        const { rows: [u] } = await client.query(`SELECT unit_number FROM prop_units WHERE id = $1`, [row.unit_id]);
        return { contact: c, unitNumber: (u?.unit_number as string | undefined) ?? '' };
      });
      if (contact?.tenant_phone) {
        const deductions = parseFloat(String(body.deductions_ttd));
        const deposit    = parseFloat(String(row.amount_ttd));
        const refund     = parseFloat(String(body.refund_amount_ttd));
        const label = `Deposit reconciliation — ${unitNumber} — ${contact.tenant_name ?? ''} — refund TTD $${refund.toFixed(2)}`;
        await withOwnerRLS(propertiesPool, ownerId, async client => {
          await client.query(
            `INSERT INTO prop_wa_pending_approvals
               (owner_id, approval_type, template_name, to_phone, components, context_label, related_id)
             VALUES ($1,'DEPOSIT_RECON','jag_ren_deposit_recon',$2,$3,$4,$5)`,
            [ownerId, contact.tenant_phone,
             JSON.stringify([{ type: 'body', parameters: [
               { type: 'text', text: contact.tenant_name ?? '' },
               { type: 'text', text: unitNumber },
               { type: 'text', text: `TTD $${deposit.toFixed(2)}` },
               { type: 'text', text: `TTD $${deductions.toFixed(2)}` },
               { type: 'text', text: body.deduction_notes ?? 'N/A' },
               { type: 'text', text: `TTD $${refund.toFixed(2)}` },
               // The lease (lib/lease-pdf.ts, SECURITY DEPOSIT) and the deposit
               // receipt both promise the refund within 30 days — this default
               // said 14.
               { type: 'text', text: body.refund_date ?? 'within 30 days' },
               { type: 'text', text: process.env.JAG_MANAGER_PHONE ?? '' },
             ]}]),
             label, row.id],
          );
        });
      }
    } catch (e) {
      logger.warn({ entity: 'PROPERTIES', action: 'WA_DEPOSIT_RECON_QUEUE_FAILED', record_id: row.id, error_message: (e as Error).message });
    }

    res.json(ok(row));
  } catch (e) { next(e); }
});

depositsRouter.get('/:id/receipt', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const ownerId = req.rlsCtx.userId;
    if (!ownerId) return void res.status(401).json(err('Unauthorised', 'UNAUTHORIZED'));
    const { id } = IdParam.parse(req.params);

    const row = await withOwnerRLS(propertiesPool, ownerId, async client => {
      const { rows } = await client.query(
        `SELECT d.*, u.unit_number, p.name AS property_name, p.address_line1
         FROM prop_deposits d
         JOIN prop_units u ON u.id = d.unit_id
         LEFT JOIN prop_properties p ON p.id = u.property_id
         WHERE d.id = $1 AND d.owner_id = $2`,
        [id, ownerId],
      );
      return rows[0] ?? null;
    });
    if (!row) return void res.status(404).json(err('Deposit not found', 'NOT_FOUND'));

    const html = generateDepositReceiptHtml(row);
    res.setHeader('Content-Type', 'text/html');
    res.send(html);
  } catch (e) { next(e); }
});

// Every stored value is escaped: the receipt opens in a tab the app opened,
// and a tenant name can come from the public application form (lib/html.ts).
export function generateDepositReceiptHtml(d: Record<string, unknown>): string {
  const e = escapeHtml;
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<title>Security Deposit Receipt ${e(d['receipt_number'])}</title>
<style>body{font-family:Arial,sans-serif;max-width:700px;margin:40px auto;color:#222}
.brand{display:flex;align-items:center;gap:12px;margin-bottom:16px}
.brand img{width:48px;height:48px;border-radius:6px}
h1{font-size:20px}table{width:100%;border-collapse:collapse}
td{padding:8px 12px;border-bottom:1px solid #eee}td:first-child{font-weight:bold;width:40%}
.notice{background:#f5f5f5;padding:12px;margin-top:20px;font-size:13px}</style></head>
<body>
<div class="brand"><img src="https://jagcorporate.com/jag-logo.png" alt="JAG Properties"><strong>JAG Properties Management Ltd</strong></div>
<h1>Security Deposit Receipt</h1>
<p style="color:#555;margin-top:-6px">Managed on behalf of the Landlord, <strong>Robert Johnson-Attin</strong> · Trinidad &amp; Tobago</p>
<table>
<tr><td>Landlord</td><td>Robert Johnson-Attin</td></tr>
<tr><td>Receipt No.</td><td>${e(d['receipt_number'])}</td></tr>
<tr><td>Date</td><td>${e(isoDate(d['received_date']))}</td></tr>
<tr><td>Tenant</td><td>${e(d['tenant_name'])}</td></tr>
<tr><td>Property</td><td>${e(d['property_name'] ?? '—')} — Unit ${e(d['unit_number'] ?? '—')}</td></tr>
<tr><td>Amount</td><td>TTD $${parseFloat(String(d['amount_ttd'] ?? 0)).toLocaleString('en-TT', { minimumFractionDigits: 2 })}</td></tr>
<tr><td>Months Equivalent</td><td>${e(d['months_equivalent'] ?? '—')}</td></tr>
<tr><td>Payment Method</td><td>${e(d['payment_method'] ?? '—')}</td></tr>
<tr><td>Bank Reference</td><td>${e(d['reference_number'] || '—')}</td></tr>
<tr><td>Held In Account</td><td>${e(d['held_in_account'] || '—')}</td></tr>
</table>
<div class="notice">This deposit is held as security and will be returned within 30 days of tenancy end, less any deductions for damage or outstanding rent.</div>
<p style="margin-top:16px;font-size:13px;color:#555">Received with thanks by <strong>Robert Johnson-Attin</strong>, Landlord.</p>
</body></html>`;
}
